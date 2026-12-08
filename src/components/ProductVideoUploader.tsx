import React, { useRef, useState } from 'react';
import { Film, Upload, Trash2, Play, Loader2, CheckCircle2, Link2 } from 'lucide-react';
import { FirebaseStorage, ref, uploadBytesResumable, getDownloadURL } from 'firebase/storage';
import { cn } from '../lib/utils';

export const isVideoMediaUrl = (url?: any): boolean => {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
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

export const uploadProductVideo = async (
  file: File,
  storage: FirebaseStorage,
  onProgress?: (pct: number) => void
): Promise<string> => {
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');

  const uploadToServer = (): Promise<string> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const formData = new FormData();
      formData.append('file', file);

      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable && onProgress) {
          onProgress(Math.round((event.loaded / event.total) * 100));
        }
      });

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const data = JSON.parse(xhr.responseText);
            if (data.success && data.url) {
              resolve(data.url);
            } else {
              reject(new Error(data.error || 'Video upload failed'));
            }
          } catch {
            reject(new Error('Invalid upload response from server'));
          }
        } else {
          reject(new Error(`Server returned status ${xhr.status}`));
        }
      };

      xhr.onerror = () => reject(new Error('Network error uploading video'));
      xhr.open('POST', '/api/upload');
      xhr.send(formData);
    });

  return new Promise((resolve, reject) => {
    try {
      const storageRef = ref(storage, `videos/${Date.now()}-${safeName}`);
      const uploadTask = uploadBytesResumable(storageRef, file, {
        contentType: file.type || 'video/mp4',
      });

      uploadTask.on(
        'state_changed',
        (snapshot) => {
          if (snapshot.totalBytes > 0 && onProgress) {
            const pct = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
            onProgress(pct);
          }
        },
        async (fbError) => {
          console.warn('Firebase Storage video upload fallback to server:', fbError);
          try {
            const serverUrl = await uploadToServer();
            resolve(serverUrl);
          } catch (serverErr: any) {
            reject(serverErr || fbError);
          }
        },
        async () => {
          try {
            const downloadURL = await getDownloadURL(uploadTask.snapshot.ref);
            resolve(downloadURL);
          } catch (urlErr) {
            try {
              const serverUrl = await uploadToServer();
              resolve(serverUrl);
            } catch {
              reject(urlErr);
            }
          }
        }
      );
    } catch (initErr) {
      uploadToServer().then(resolve).catch(() => reject(initErr));
    }
  });
};

interface ProductVideoUploaderProps {
  videoUrl?: string;
  storage: FirebaseStorage;
  sanitizeMediaUrl: (url: any, isVideoAlt?: boolean) => string;
  onChange: (newVideoUrl: string) => void;
  compact?: boolean;
  label?: string;
}

export const ProductVideoUploader: React.FC<ProductVideoUploaderProps> = ({
  videoUrl = '',
  storage,
  sanitizeMediaUrl,
  onChange,
  compact = false,
  label = 'Product Video Showcase',
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);

  const hasVideo = Boolean(videoUrl && videoUrl.trim());
  const resolvedVideoSrc = hasVideo ? sanitizeMediaUrl(videoUrl, true) : '';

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

    const maxBytes = 200 * 1024 * 1024; // 200MB matching server limit
    if (file.size > maxBytes) {
      setError('Video file exceeds the 200MB limit.');
      return;
    }

    setError(null);
    setIsUploading(true);
    setProgress(0);

    try {
      const uploadedUrl = await uploadProductVideo(file, storage, setProgress);
      onChange(uploadedUrl);
      setShowPreview(true);
    } catch (err: any) {
      console.error('Product video upload failed:', err);
      setError(err?.message || 'Could not upload video. Please try again.');
    } finally {
      setIsUploading(false);
      setProgress(0);
    }
  };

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
          {hasVideo && !isUploading && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-[#25D366]/15 border border-[#25D366]/35 text-[#5ce18c] text-[7px] tracking-[0.18em] uppercase font-bold">
              <CheckCircle2 className="w-2.5 h-2.5" />
              Ready
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {hasVideo && !isUploading && (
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
                onClick={() => {
                  onChange('');
                  setShowPreview(false);
                }}
                className="inline-flex items-center gap-1 px-2 py-1 border border-red-500/35 bg-red-500/10 hover:bg-red-500/25 text-red-300 text-[8px] tracking-[0.15em] uppercase font-bold transition-colors cursor-pointer"
                title="Remove Product Video"
              >
                <Trash2 className="w-2.5 h-2.5" />
              </button>
            </>
          )}

          <button
            type="button"
            disabled={isUploading}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 antique-btn-primary text-[8px] tracking-[0.2em] uppercase font-bold transition-all disabled:opacity-50 cursor-pointer"
          >
            {isUploading ? (
              <>
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>{progress}%</span>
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

      {/* Upload Progress Bar */}
      {isUploading && (
        <div className="space-y-1">
          <div className="w-full h-1.5 bg-[#1b150e] overflow-hidden border border-[#c9a259]/25">
            <div
              className="h-full bg-gradient-to-r from-[#8b6a30] via-[#e5ca8b] to-[#c9a259] transition-all duration-200"
              style={{ width: `${Math.max(progress, 6)}%` }}
            />
          </div>
          <p className="text-[8px] tracking-[0.2em] uppercase text-[#cbbba0]">
            Uploading product video... {progress}%
          </p>
        </div>
      )}

      {/* Video URL / Google Drive Link Input */}
      <div className="relative flex items-center">
        <Link2 className="w-3 h-3 text-[#c9a259]/60 absolute left-2.5 pointer-events-none" />
        <input
          type="text"
          value={videoUrl}
          onChange={(e) => {
            setError(null);
            onChange(e.target.value);
          }}
          placeholder="Upload a video or paste MP4 / Google Drive video link..."
          className="w-full bg-[#1b150e]/90 border border-[#c9a259]/25 pl-7 pr-2.5 py-1.5 text-[9px] font-mono text-[#f2e6cf] placeholder:text-[#cbbba0]/40 outline-none focus:border-[#e5ca8b] transition-colors"
        />
      </div>

      {error && (
        <p className="text-[9px] text-red-400 tracking-wide">{error}</p>
      )}

      {/* Collapsible Inline Video Preview */}
      {hasVideo && showPreview && (
        <div className="relative overflow-hidden border border-[#c9a259]/30 bg-[#0d0a07] aspect-video">
          <video
            key={resolvedVideoSrc}
            src={resolvedVideoSrc}
            controls
            playsInline
            muted
            loop
            className="w-full h-full object-contain"
          />
        </div>
      )}
    </div>
  );
};
