import React, { useEffect, useRef, useState } from 'react';
import {
  Film,
  Upload,
  Trash2,
  Play,
  Pause,
  Volume2,
  VolumeX,
  Loader2,
  CheckCircle2,
  Link2,
  AlertTriangle,
  Cloud,
} from 'lucide-react';
import { FirebaseStorage, ref, uploadBytesResumable, getDownloadURL } from 'firebase/storage';
import {
  Firestore,
  doc,
  setDoc,
  getDoc,
  getDocs,
  collection,
  deleteDoc,
} from 'firebase/firestore';
import { Auth } from 'firebase/auth';
import { cn } from '../lib/utils';

export const FIRESTORE_VIDEO_PREFIX = 'firestore-video://';
const MAX_FIRESTORE_VIDEO_BYTES = 25 * 1024 * 1024; // 25MB persistent cloud video limit in Firestore chunks
const CHUNK_BINARY_SIZE = 480 * 1024; // ~480KB raw bytes -> ~640KB base64 (safely under 1MB Firestore doc limit)

const firestoreVideoBlobCache = new Map<string, string>();
const firestoreVideoPendingLoads = new Map<string, Promise<string>>();

export const isFirestoreVideoUrl = (url?: any): boolean =>
  typeof url === 'string' && url.trim().startsWith(FIRESTORE_VIDEO_PREFIX);

export const extractGoogleDriveFileId = (url: string): string | null => {
  if (!url) return null;
  const trimmed = url.trim();
  const dMatch = trimmed.match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  if (dMatch) return dMatch[1];
  const idMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]{20,})/);
  if (idMatch) return idMatch[1];
  if (trimmed.includes('drive.google.com') || trimmed.includes('googledrive.com')) {
    const fallback = trimmed.match(/([a-zA-Z0-9_-]{25,})/);
    if (fallback) return fallback[1];
  }
  return null;
};

export const extractYouTubeEmbedUrl = (url: string): string | null => {
  if (!url) return null;
  const trimmed = url.trim();
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
  ];
  for (const rx of patterns) {
    const m = trimmed.match(rx);
    if (m?.[1]) {
      return `https://www.youtube.com/embed/${m[1]}?rel=0&playsinline=1`;
    }
  }
  return null;
};

export const extractVimeoEmbedUrl = (url: string): string | null => {
  if (!url) return null;
  const m = url.trim().match(/vimeo\.com\/(?:video\/)?(\d+)/);
  return m?.[1] ? `https://player.vimeo.com/video/${m[1]}` : null;
};

export const isVideoMediaUrl = (url?: any): boolean => {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (isFirestoreVideoUrl(trimmed)) return true;
  if (extractYouTubeEmbedUrl(trimmed) || extractVimeoEmbedUrl(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  const basePath = lower.split('?')[0];
  return Boolean(
    basePath.match(/\.(mp4|webm|ogg|mov|m4v|avi|mkv)$/i) ||
      lower.includes('export=media') ||
      lower.includes('export=download') ||
      (lower.includes('firebasestorage.googleapis.com') &&
        (lower.includes('videos%2f') ||
          lower.includes('/videos/') ||
          lower.match(/\.(mp4|webm|ogg|mov|m4v)(\?|$)/i))) ||
      (lower.includes('/uploads/') && lower.match(/\.(mp4|webm|ogg|mov|m4v|avi|mkv)/i))
  );
};

const uint8ArrayToBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    binary += String.fromCharCode.apply(null, Array.from(slice));
  }
  return btoa(binary);
};

const base64ToUint8Array = (b64: string): Uint8Array => {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const uploadVideoToFirestoreVault = async (
  file: File,
  db: Firestore,
  onProgress?: (pct: number) => void
): Promise<string> => {
  if (file.size > MAX_FIRESTORE_VIDEO_BYTES) {
    throw new Error(
      'Video is larger than 25MB. Please compress it under 25MB to upload directly, or upload it to Google Drive / YouTube and paste the link below.'
    );
  }

  onProgress?.(5);
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const totalChunks = Math.max(1, Math.ceil(bytes.length / CHUNK_BINARY_SIZE));
  const videoId = `vid_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const mimeType =
    file.type ||
    (file.name.toLowerCase().endsWith('.webm')
      ? 'video/webm'
      : file.name.toLowerCase().endsWith('.mov')
      ? 'video/mp4'
      : 'video/mp4');

  // Upload chunks in small parallel batches of 3 for speed + smooth progress
  let completed = 0;
  const batchSize = 3;
  for (let start = 0; start < totalChunks; start += batchSize) {
    const batchPromises: Promise<void>[] = [];
    for (let idx = start; idx < Math.min(start + batchSize, totalChunks); idx++) {
      const slice = bytes.subarray(idx * CHUNK_BINARY_SIZE, (idx + 1) * CHUNK_BINARY_SIZE);
      const b64 = uint8ArrayToBase64(slice);
      batchPromises.push(
        setDoc(doc(db, 'product_videos', videoId, 'chunks', String(idx)), {
          index: idx,
          data: b64,
        }).then(() => {
          completed += 1;
          const pct = Math.min(94, Math.round(8 + (completed / totalChunks) * 86));
          onProgress?.(pct);
        })
      );
    }
    await Promise.all(batchPromises);
  }

  await setDoc(doc(db, 'product_videos', videoId), {
    id: videoId,
    fileName: file.name,
    mimeType,
    size: file.size,
    totalChunks,
    createdAt: Date.now(),
  });

  // Prime local cache immediately so preview plays with zero delay
  const blob = new Blob([bytes], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  firestoreVideoBlobCache.set(videoId, blobUrl);

  onProgress?.(100);
  return `${FIRESTORE_VIDEO_PREFIX}${videoId}`;
};

export const loadFirestoreVideoBlobUrl = async (
  videoRefUrl: string,
  db: Firestore
): Promise<string> => {
  const videoId = videoRefUrl.trim().slice(FIRESTORE_VIDEO_PREFIX.length);
  if (!videoId) throw new Error('Invalid cloud video reference.');

  const cached = firestoreVideoBlobCache.get(videoId);
  if (cached) return cached;

  const existingPromise = firestoreVideoPendingLoads.get(videoId);
  if (existingPromise) return existingPromise;

  const loadPromise = (async () => {
    const metaSnap = await getDoc(doc(db, 'product_videos', videoId));
    if (!metaSnap.exists()) {
      throw new Error('Video not found in cloud database.');
    }
    const meta = metaSnap.data();
    const mimeType = typeof meta.mimeType === 'string' && meta.mimeType ? meta.mimeType : 'video/mp4';

    const chunksSnap = await getDocs(collection(db, 'product_videos', videoId, 'chunks'));
    const sorted = chunksSnap.docs
      .map((d) => d.data() as { index: number; data: string })
      .sort((a, b) => a.index - b.index);

    if (sorted.length === 0) {
      throw new Error('Video data chunks are missing.');
    }

    const parts: BlobPart[] = sorted.map((c) => base64ToUint8Array(c.data) as BlobPart);
    const blob = new Blob(parts, { type: mimeType });
    const blobUrl = URL.createObjectURL(blob);
    firestoreVideoBlobCache.set(videoId, blobUrl);
    return blobUrl;
  })();

  firestoreVideoPendingLoads.set(videoId, loadPromise);
  try {
    return await loadPromise;
  } finally {
    firestoreVideoPendingLoads.delete(videoId);
  }
};

export const deleteFirestoreVideo = async (videoRefUrl: string, db: Firestore): Promise<void> => {
  if (!isFirestoreVideoUrl(videoRefUrl)) return;
  const videoId = videoRefUrl.trim().slice(FIRESTORE_VIDEO_PREFIX.length);
  if (!videoId) return;
  try {
    const chunksSnap = await getDocs(collection(db, 'product_videos', videoId, 'chunks'));
    await Promise.all(chunksSnap.docs.map((d) => deleteDoc(d.ref)));
    await deleteDoc(doc(db, 'product_videos', videoId));
    const cached = firestoreVideoBlobCache.get(videoId);
    if (cached) {
      URL.revokeObjectURL(cached);
      firestoreVideoBlobCache.delete(videoId);
    }
  } catch (err) {
    console.warn('Could not clean up previous Firestore video:', err);
  }
};

const tryFirebaseStorageUpload = (
  file: File,
  storage: FirebaseStorage,
  onProgress?: (pct: number) => void
): Promise<string> => {
  return new Promise((resolve, reject) => {
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    let settled = false;
    let lastBytes = 0;

    try {
      const storageRef = ref(storage, `videos/${Date.now()}-${safeName}`);
      const uploadTask = uploadBytesResumable(storageRef, file, {
        contentType: file.type || 'video/mp4',
      });

      // If Firebase Storage bucket is unprovisioned or CORS-blocked, SDK retries silently for 10 mins.
      // Abort quickly (6s stall) so we immediately switch to permanent Firestore Cloud Video Vault.
      const stallTimer = window.setTimeout(() => {
        if (!settled && lastBytes === 0) {
          settled = true;
          try {
            uploadTask.cancel();
          } catch {
            // ignore cancel errors
          }
          reject(new Error('Firebase Storage timed out'));
        }
      }, 6000);

      uploadTask.on(
        'state_changed',
        (snapshot) => {
          lastBytes = snapshot.bytesTransferred;
          if (snapshot.totalBytes > 0 && onProgress) {
            onProgress(Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100));
          }
        },
        (err) => {
          window.clearTimeout(stallTimer);
          if (!settled) {
            settled = true;
            reject(err);
          }
        },
        async () => {
          window.clearTimeout(stallTimer);
          if (settled) return;
          try {
            const downloadURL = await getDownloadURL(uploadTask.snapshot.ref);
            settled = true;
            resolve(downloadURL);
          } catch (urlErr) {
            settled = true;
            reject(urlErr);
          }
        }
      );
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
  });
};

export const uploadProductVideo = async (
  file: File,
  storage: FirebaseStorage,
  db: Firestore,
  auth: Auth,
  onProgress?: (pct: number) => void
): Promise<{ url: string; destination: 'storage' | 'firestore' }> => {
  if (!auth.currentUser) {
    throw new Error(
      'You must be signed in with your admin Google account (salilfeb4@gmail.com) so uploaded videos are saved permanently after publishing.'
    );
  }

  try {
    const storageUrl = await tryFirebaseStorageUpload(file, storage, onProgress);
    return { url: storageUrl, destination: 'storage' };
  } catch (storageErr) {
    console.warn('Firebase Storage unavailable, saving video permanently to Firestore Cloud Vault:', storageErr);
    onProgress?.(5);
    const firestoreUrl = await uploadVideoToFirestoreVault(file, db, onProgress);
    return { url: firestoreUrl, destination: 'firestore' };
  }
};

const compressImageToDataUrl = (file: File, maxDim = 1400, quality = 0.82): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Could not process image'));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve(dataUrl);
      };
      img.onerror = () => reject(new Error('Invalid image file'));
      img.src = String(reader.result || '');
    };
    reader.onerror = () => reject(new Error('Could not read image file'));
    reader.readAsDataURL(file);
  });

export const uploadPersistentMediaFile = async (
  file: File,
  storage: FirebaseStorage,
  db: Firestore,
  auth: Auth,
  onProgress?: (pct: number) => void
): Promise<string> => {
  const isVideoFile =
    file.type.startsWith('video/') ||
    Boolean(file.name.match(/\.(mp4|webm|ogg|mov|m4v|avi|mkv)$/i));

  if (isVideoFile) {
    const { url } = await uploadProductVideo(file, storage, db, auth, onProgress);
    return url;
  }

  if (!auth.currentUser) {
    throw new Error(
      'Please sign in with your admin Google account (salilfeb4@gmail.com) so uploaded images save permanently after publishing.'
    );
  }

  try {
    return await tryFirebaseStorageUpload(file, storage, onProgress);
  } catch (storageErr) {
    console.warn('Firebase Storage unavailable for image, storing compressed image directly in cloud:', storageErr);
    onProgress?.(40);
    const dataUrl = await compressImageToDataUrl(file, 1400, 0.82);
    onProgress?.(100);
    return dataUrl;
  }
};

interface ProductVideoPlayerProps {
  videoUrl: string;
  db: Firestore;
  sanitizeMediaUrl: (url: any, isVideoAlt?: boolean) => string;
  poster?: string;
  className?: string;
  autoPlay?: boolean;
  muted?: boolean;
  loop?: boolean;
  isAdmin?: boolean;
  showControls?: boolean;
}

export const ProductVideoPlayer: React.FC<ProductVideoPlayerProps> = ({
  videoUrl,
  db,
  sanitizeMediaUrl,
  poster,
  className,
  autoPlay = true,
  muted = false,
  loop = true,
  isAdmin = false,
  showControls = true,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [resolvedBlobUrl, setResolvedBlobUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [isPlaying, setIsPlaying] = useState(autoPlay);
  const [isMuted, setIsMuted] = useState(muted);

  const trimmed = (videoUrl || '').trim();
  const isFsVideo = isFirestoreVideoUrl(trimmed);
  const driveId =
    trimmed.includes('drive.google.com') ||
    trimmed.includes('googledrive.com') ||
    trimmed.includes('drive.usercontent.google.com')
      ? extractGoogleDriveFileId(trimmed)
      : null;
  const youtubeEmbed = extractYouTubeEmbedUrl(trimmed);
  const vimeoEmbed = extractVimeoEmbedUrl(trimmed);

  useEffect(() => {
    setIsMuted(muted);
    if (videoRef.current) {
      videoRef.current.muted = muted;
    }
  }, [muted]);

  useEffect(() => {
    setLoadError(null);
    setRetryCount(0);
    setIsPlaying(autoPlay);
    setIsBuffering(true);
    if (!isFsVideo) {
      setResolvedBlobUrl(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    loadFirestoreVideoBlobUrl(trimmed, db)
      .then((blobUrl) => {
        if (!cancelled) {
          setResolvedBlobUrl(blobUrl);
          setIsLoading(false);
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          console.error('Failed to load Firestore video:', err);
          setLoadError(err?.message || 'Unable to load product video.');
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [trimmed, isFsVideo, db, autoPlay]);

  if (!trimmed) return null;

  if (youtubeEmbed) {
    return (
      <iframe
        key={`yt-video-${youtubeEmbed}`}
        src={youtubeEmbed}
        title="Product Video"
        className={cn('w-full h-full min-h-[280px] border-0 bg-black', className)}
        allow="autoplay; encrypted-media; fullscreen"
        allowFullScreen
      />
    );
  }

  if (vimeoEmbed) {
    return (
      <iframe
        key={`vimeo-video-${vimeoEmbed}`}
        src={vimeoEmbed}
        title="Product Video"
        className={cn('w-full h-full min-h-[280px] border-0 bg-black', className)}
        allow="autoplay; fullscreen"
        allowFullScreen
      />
    );
  }

  if (isFsVideo && isLoading) {
    return (
      <div
        className={cn(
          'w-full h-full min-h-[240px] flex flex-col items-center justify-center gap-3 bg-[#0d0a07] text-[#e5ca8b] p-6',
          className
        )}
      >
        <Loader2 className="w-7 h-7 animate-spin" />
        <span className="text-[10px] tracking-[0.3em] uppercase">Loading Product Video...</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div
        className={cn(
          'w-full h-full min-h-[220px] flex flex-col items-center justify-center gap-3 bg-[#14100b] border border-[#c9a259]/30 text-center p-6',
          className
        )}
      >
        <AlertTriangle className="w-7 h-7 text-[#e5ca8b]" />
        <p className="text-xs text-[#f2e6cf] max-w-sm leading-relaxed">{loadError}</p>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setLoadError(null);
            setIsBuffering(true);
            setRetryCount((prev) => prev + 1);
          }}
          className="px-4 py-1.5 border border-[#c9a259]/50 bg-[#c9a259]/15 hover:bg-[#c9a259] hover:text-[#14100b] text-[#e5ca8b] text-[10px] tracking-[0.25em] uppercase font-bold transition-colors cursor-pointer"
        >
          Retry Video
        </button>
        {isAdmin && trimmed.startsWith('/uploads/') && (
          <p className="text-[10px] text-[#cbbba0] max-w-sm leading-relaxed">
            This video was saved to temporary storage before publishing. Please re-upload it now to
            store it permanently in the cloud.
          </p>
        )}
      </div>
    );
  }

  const finalSrc = isFsVideo
    ? resolvedBlobUrl || ''
    : driveId
      ? `/api/drive-video/${driveId}${retryCount > 0 ? `?r=${retryCount}` : ''}`
      : sanitizeMediaUrl(trimmed, true);
  if (!finalSrc) return null;

  const togglePlay = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      vid.play().catch(() => {
        vid.muted = true;
        setIsMuted(true);
        vid.play().catch(() => {});
      });
    } else {
      vid.pause();
    }
  };

  const toggleMute = (e: React.MouseEvent) => {
    e.stopPropagation();
    const vid = videoRef.current;
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    if (vid) {
      vid.muted = nextMuted;
      if (!nextMuted && vid.paused) {
        vid.play().catch(() => {});
      }
    }
  };

  const handleVideoError = () => {
    setIsBuffering(false);
    if (driveId && retryCount < 1) {
      setIsBuffering(true);
      setRetryCount(1);
      return;
    }
    if (trimmed.startsWith('/uploads/')) {
      setLoadError(
        'This video file is no longer available after publishing. Please re-upload it using the Upload Video button.'
      );
    } else {
      setLoadError(
        'Unable to stream this video right now. If using Google Drive, please make sure sharing is set to "Anyone with the link".'
      );
    }
  };

  const videoElement = (
    <video
      ref={videoRef}
      key={`html5-video-${finalSrc}`}
      src={finalSrc}
      poster={poster}
      controls={false}
      controlsList="nodownload noplaybackrate"
      disablePictureInPicture
      autoPlay={autoPlay}
      muted={isMuted}
      loop={loop}
      playsInline
      onPlay={() => {
        setIsPlaying(true);
        setIsBuffering(false);
      }}
      onPause={() => setIsPlaying(false)}
      onLoadedData={() => setIsBuffering(false)}
      onCanPlay={() => setIsBuffering(false)}
      onWaiting={() => setIsBuffering(true)}
      onClick={showControls ? togglePlay : undefined}
      onError={handleVideoError}
      className={cn(
        'clean-luxury-video max-w-full max-h-full w-auto h-auto object-contain bg-black outline-none',
        showControls && 'cursor-pointer',
        className
      )}
    />
  );

  if (!showControls) {
    return videoElement;
  }

  return (
    <div className="relative w-full h-full flex items-center justify-center overflow-hidden">
      {videoElement}

      {/* Subtle loading indicator while video stream starts */}
      {isBuffering && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="w-10 h-10 rounded-full bg-[#14100b]/70 border border-[#c9a259]/45 flex items-center justify-center backdrop-blur-sm">
            <Loader2 className="w-5 h-5 text-[#e5ca8b] animate-spin" />
          </div>
        </div>
      )}

      {/* Subtle antique center play icon only when paused */}
      {!isPlaying && !isBuffering && (
        <button
          type="button"
          onClick={togglePlay}
          aria-label="Play video"
          className="absolute inset-0 flex items-center justify-center bg-[#0d0a07]/15 transition-opacity cursor-pointer"
        >
          <span className="w-14 h-14 rounded-full bg-[#14100b]/80 border border-[#e5ca8b]/60 text-[#e5ca8b] flex items-center justify-center shadow-2xl backdrop-blur-sm hover:scale-105 transition-transform">
            <Play className="w-6 h-6 fill-current ml-0.5" />
          </span>
        </button>
      )}

      {/* Discreet antique-gold corner controls — zero progress bar clutter */}
      <div className="absolute bottom-3 right-3 z-20 flex items-center gap-2">
        <button
          type="button"
          onClick={togglePlay}
          aria-label={isPlaying ? 'Pause video' : 'Play video'}
          title={isPlaying ? 'Pause' : 'Play'}
          className="w-9 h-9 rounded-full bg-[#14100b]/75 hover:bg-[#c9a259] hover:text-[#14100b] text-[#f2e6cf] border border-[#c9a259]/45 flex items-center justify-center backdrop-blur-sm shadow-lg transition-colors cursor-pointer"
        >
          {isPlaying ? (
            <Pause className="w-4 h-4" />
          ) : (
            <Play className="w-4 h-4 fill-current ml-0.5" />
          )}
        </button>
        <button
          type="button"
          onClick={toggleMute}
          aria-label={isMuted ? 'Unmute video' : 'Mute video'}
          title={isMuted ? 'Unmute' : 'Mute'}
          className="w-9 h-9 rounded-full bg-[#14100b]/75 hover:bg-[#c9a259] hover:text-[#14100b] text-[#f2e6cf] border border-[#c9a259]/45 flex items-center justify-center backdrop-blur-sm shadow-lg transition-colors cursor-pointer"
        >
          {isMuted ? (
            <VolumeX className="w-4 h-4" />
          ) : (
            <Volume2 className="w-4 h-4" />
          )}
        </button>
      </div>
    </div>
  );
};

interface ProductVideoUploaderProps {
  videoUrl?: string;
  storage: FirebaseStorage;
  db: Firestore;
  auth: Auth;
  sanitizeMediaUrl: (url: any, isVideoAlt?: boolean) => string;
  onChange: (newVideoUrl: string) => Promise<void> | void;
  onRequestGoogleSignIn?: () => void;
  compact?: boolean;
  label?: string;
}

export const ProductVideoUploader: React.FC<ProductVideoUploaderProps> = ({
  videoUrl = '',
  storage,
  db,
  auth,
  sanitizeMediaUrl,
  onChange,
  onRequestGoogleSignIn,
  compact = false,
  label = 'Product Video Showcase',
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);

  const hasVideo = Boolean(videoUrl && videoUrl.trim());
  const isEphemeralUpload = hasVideo && videoUrl.trim().startsWith('/uploads/');
  const isCloudSaved =
    hasVideo &&
    !isEphemeralUpload &&
    (isFirestoreVideoUrl(videoUrl) ||
      videoUrl.includes('firebasestorage.googleapis.com') ||
      videoUrl.startsWith('http'));

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const looksLikeVideo =
      file.type.startsWith('video/') ||
      Boolean(file.name.match(/\.(mp4|webm|ogg|mov|m4v|avi|mkv)$/i));

    if (!looksLikeVideo) {
      setError('Please select a valid video file (MP4, MOV, WebM).');
      return;
    }

    const previousUrl = videoUrl;
    setError(null);
    setStatusMessage(null);
    setIsUploading(true);
    setProgress(0);

    try {
      const { url: uploadedUrl } = await uploadProductVideo(
        file,
        storage,
        db,
        auth,
        setProgress
      );

      setIsUploading(false);
      setIsSaving(true);
      await onChange(uploadedUrl);

      // Clean up old Firestore video chunks if replacing one
      if (previousUrl && previousUrl !== uploadedUrl && isFirestoreVideoUrl(previousUrl)) {
        deleteFirestoreVideo(previousUrl, db);
      }

      setShowPreview(true);
      setStatusMessage('Saved permanently to cloud — visible after publishing.');
    } catch (err: any) {
      console.error('Product video upload/save failed:', err);
      const rawMsg = err?.message || 'Could not upload video. Please try again.';
      if (rawMsg.includes('Missing or insufficient permissions') || rawMsg.includes('permission-denied')) {
        setError(
          'Cloud save blocked by permissions. Please sign in with your admin Google account (salilfeb4@gmail.com) and try again.'
        );
      } else {
        setError(rawMsg);
      }
    } finally {
      setIsUploading(false);
      setIsSaving(false);
      setProgress(0);
    }
  };

  const handleRemoveVideo = async () => {
    const oldUrl = videoUrl;
    setError(null);
    setStatusMessage(null);
    setIsSaving(true);
    try {
      await onChange('');
      setShowPreview(false);
      if (oldUrl && isFirestoreVideoUrl(oldUrl)) {
        deleteFirestoreVideo(oldUrl, db);
      }
    } catch (err: any) {
      setError(err?.message || 'Could not remove video.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleManualUrlChange = async (newVal: string) => {
    setError(null);
    setStatusMessage(null);
    try {
      await onChange(newVal);
    } catch (err: any) {
      const rawMsg = err?.message || 'Could not save video link.';
      if (rawMsg.includes('Missing or insufficient permissions') || rawMsg.includes('permission-denied')) {
        setError(
          'Could not save to cloud. Please sign in with your admin Google account (salilfeb4@gmail.com).'
        );
      } else {
        setError(rawMsg);
      }
    }
  };

  const isBusy = isUploading || isSaving;

  return (
    <div
      className={cn(
        'border border-[#c9a259]/35 bg-[#14100b]/85 transition-colors space-y-2.5',
        compact ? 'p-2.5' : 'p-3.5'
      )}
      onClick={(e) => e.stopPropagation()}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*,.mp4,.mov,.webm,.m4v,.ogg"
        onChange={handleFileSelect}
        className="hidden"
      />

      {/* Header Row */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Film className="w-3.5 h-3.5 text-[#e5ca8b] shrink-0" />
          <span className="text-[9px] tracking-[0.22em] uppercase font-bold text-[#e5ca8b]">
            {label}
          </span>
          {isCloudSaved && !isBusy && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-[#25D366]/15 border border-[#25D366]/35 text-[#5ce18c] text-[7px] tracking-[0.18em] uppercase font-bold">
              <Cloud className="w-2.5 h-2.5" />
              Cloud Saved
            </span>
          )}
          {isEphemeralUpload && !isBusy && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-amber-500/15 border border-amber-400/45 text-amber-300 text-[7px] tracking-[0.15em] uppercase font-bold">
              <AlertTriangle className="w-2.5 h-2.5" />
              Re-upload Needed
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {hasVideo && !isBusy && (
            <>
              <button
                type="button"
                onClick={() => setShowPreview((prev) => !prev)}
                className="inline-flex items-center gap-1 px-2 py-1 border border-[#c9a259]/35 bg-[#c9a259]/10 hover:bg-[#c9a259]/25 text-[#e5ca8b] text-[8px] tracking-[0.18em] uppercase font-bold transition-colors cursor-pointer"
                title={showPreview ? 'Hide Video Preview' : 'Preview Video'}
              >
                <Play className="w-2.5 h-2.5 fill-current" />
                {showPreview ? 'Hide' : 'Preview'}
              </button>
              <button
                type="button"
                onClick={handleRemoveVideo}
                className="inline-flex items-center gap-1 px-2 py-1 border border-red-500/35 bg-red-500/10 hover:bg-red-500/25 text-red-300 text-[8px] tracking-[0.15em] uppercase font-bold transition-colors cursor-pointer"
                title="Remove Product Video"
              >
                <Trash2 className="w-2.5 h-2.5" />
              </button>
            </>
          )}

          <button
            type="button"
            disabled={isBusy}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 antique-btn-primary text-[8px] tracking-[0.2em] uppercase font-bold transition-all disabled:opacity-50 cursor-pointer"
          >
            {isBusy ? (
              <>
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>{isSaving ? 'Saving...' : `${progress}%`}</span>
              </>
            ) : (
              <>
                <Upload className="w-3 h-3" />
                <span>{hasVideo ? 'Replace Video' : 'Upload Video'}</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Warning if older ephemeral /uploads/ video is detected */}
      {isEphemeralUpload && !isBusy && (
        <div className="p-2 bg-amber-500/10 border border-amber-400/35 text-[9px] text-amber-200 leading-relaxed">
          This video was saved temporarily and will not show after publishing. Click{' '}
          <strong>Replace Video</strong> to upload it permanently to cloud storage.
        </div>
      )}

      {/* Upload Progress Bar */}
      {isBusy && (
        <div className="space-y-1">
          <div className="w-full h-1.5 bg-[#1b150e] overflow-hidden border border-[#c9a259]/25">
            <div
              className="h-full bg-gradient-to-r from-[#8b6a30] via-[#e5ca8b] to-[#c9a259] transition-all duration-200"
              style={{ width: `${isSaving ? 100 : Math.max(progress, 6)}%` }}
            />
          </div>
          <p className="text-[8px] tracking-[0.2em] uppercase text-[#cbbba0]">
            {isSaving
              ? 'Saving video to cloud catalog...'
              : `Uploading product video to cloud... ${progress}%`}
          </p>
        </div>
      )}

      {/* Video URL / Google Drive / YouTube Link Input */}
      <div className="relative flex items-center">
        <Link2 className="w-3 h-3 text-[#c9a259]/60 absolute left-2.5 pointer-events-none" />
        <input
          type="text"
          value={isFirestoreVideoUrl(videoUrl) ? '' : videoUrl}
          onChange={(e) => handleManualUrlChange(e.target.value)}
          placeholder={
            isFirestoreVideoUrl(videoUrl)
              ? 'Cloud video uploaded (or paste a new Drive / YouTube / MP4 link to replace)'
              : 'Upload a video (up to 25MB) or paste Google Drive / YouTube / MP4 link...'
          }
          className="w-full bg-[#1b150e]/90 border border-[#c9a259]/25 pl-7 pr-2.5 py-1.5 text-[9px] font-mono text-[#f2e6cf] placeholder:text-[#cbbba0]/45 outline-none focus:border-[#e5ca8b] transition-colors"
        />
      </div>

      {statusMessage && !error && (
        <p className="text-[9px] text-[#5ce18c] flex items-center gap-1.5">
          <CheckCircle2 className="w-3 h-3 shrink-0" />
          <span>{statusMessage}</span>
        </p>
      )}

      {error && (
        <div className="p-2 bg-red-500/10 border border-red-400/35 space-y-1.5">
          <p className="text-[9px] text-red-300 leading-relaxed">{error}</p>
          {onRequestGoogleSignIn && (
            <button
              type="button"
              onClick={onRequestGoogleSignIn}
              className="px-2.5 py-1 bg-[#c9a259] text-[#14100b] text-[8px] tracking-[0.2em] uppercase font-bold cursor-pointer"
            >
              Sign in with Google Admin
            </button>
          )}
        </div>
      )}

      {/* Collapsible Inline Video Preview */}
      {hasVideo && showPreview && (
        <div className="relative overflow-hidden border border-[#c9a259]/30 bg-[#0d0a07] aspect-video flex items-center justify-center">
          <ProductVideoPlayer
            videoUrl={videoUrl}
            db={db}
            sanitizeMediaUrl={sanitizeMediaUrl}
            autoPlay={false}
            muted={true}
            loop={true}
            isAdmin={true}
            className="w-full h-full"
          />
        </div>
      )}
    </div>
  );
};
