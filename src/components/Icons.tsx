import React from 'react';

export type IconName =
  | 'menu'
  | 'x'
  | 'plus'
  | 'up'
  | 'mic'
  | 'copy'
  | 'check'
  | 'speak'
  | 'play'
  | 'stop'
  | 'share'
  | 'share-box'
  | 'thumbs-up'
  | 'thumbs-down'
  | 'refresh'
  | 'camera'
  | 'gallery'
  | 'paperclip'
  | 'file'
  | 'edit'
  | 'search'
  | 'download';

export const Icon: React.FC<{ name: IconName; filled?: boolean }> = ({ name, filled = false }) => {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {name === 'menu' && <path d="M4 6h16M4 12h16M4 18h16" />}
      {name === 'x' && <path d="M18 6 6 18M6 6l12 12" />}
      {name === 'plus' && <path d="M12 5v14M5 12h14" />}
      {name === 'up' && <path d="M12 19V5M5 12l7-7 7 7" />}
      {name === 'mic' && (
        <>
          <rect x="9" y="3" width="6" height="12" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </>
      )}
      {name === 'copy' && (
        <>
          <rect x="9" y="9" width="11" height="11" rx="2" />
          <path d="M5 15V5a2 2 0 0 1 2-2h10" />
        </>
      )}
      {name === 'check' && <path d="M20 6 9 17l-5-5" />}
      {name === 'speak' && (
        <>
          <path d="M11 5 6 9H2v6h4l5 4V5z" />
          <path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14" />
        </>
      )}
      {name === 'play' && <polygon points="7 5 19 12 7 19 7 5" />}
      {name === 'stop' && <rect x="6" y="6" width="12" height="12" rx="2" />}
      {name === 'share' && (
        <>
          <circle cx="18" cy="5" r="3" />
          <circle cx="6" cy="12" r="3" />
          <circle cx="18" cy="19" r="3" />
          <path d="m8.7 10.7 6.6-4.4M8.7 13.3l6.6 4.4" />
        </>
      )}
      {name === 'share-box' && (
        <>
          <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
          <path d="m16 6-4-4-4 4" />
          <path d="M12 2v13" />
        </>
      )}
      {name === 'thumbs-up' && (
        <>
          <rect
            x="2"
            y="10"
            width="3.5"
            height="11"
            rx="1"
            fill={filled ? 'currentColor' : 'none'}
          />
          <path
            d="M7.5 10.5 11.4 3.2A2.2 2.2 0 0 1 15 4.8L14 10h5.6a2 2 0 0 1 1.95 2.45l-1.9 7.6A2 2 0 0 1 17.7 21.5H7.5Z"
            fill={filled ? 'currentColor' : 'none'}
          />
        </>
      )}
      {name === 'thumbs-down' && (
        <>
          <rect
            x="18.5"
            y="3"
            width="3.5"
            height="11"
            rx="1"
            fill={filled ? 'currentColor' : 'none'}
          />
          <path
            d="M16.5 13.5 12.6 20.8A2.2 2.2 0 0 1 9 19.2L10 14H4.4a2 2 0 0 1-1.95-2.45l1.9-7.6A2 2 0 0 1 6.3 2.5h10.2Z"
            fill={filled ? 'currentColor' : 'none'}
          />
        </>
      )}
      {name === 'refresh' && (
        <>
          <path d="M3 12a9 9 0 0 1 15.36-6.36L21 8" />
          <path d="M21 3v5h-5" />
          <path d="M21 12a9 9 0 0 1-15.36 6.36L3 16" />
          <path d="M3 21v-5h5" />
        </>
      )}
      {name === 'camera' && (
        <>
          <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z" />
          <circle cx="12" cy="13" r="3" />
        </>
      )}
      {name === 'gallery' && (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="m21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L6 19" />
        </>
      )}
      {name === 'paperclip' && (
        <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
      )}
      {name === 'file' && (
        <>
          <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7Z" />
          <path d="M14 2v5h5" />
          <path d="M9 13h6M9 17h4" />
        </>
      )}
      {name === 'edit' && (
        <>
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
        </>
      )}
      {name === 'search' && (
        <>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </>
      )}
      {name === 'download' && (
        <>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <path d="m7 10 5 5 5-5" />
          <path d="M12 15V3" />
        </>
      )}
    </svg>
  );
};
