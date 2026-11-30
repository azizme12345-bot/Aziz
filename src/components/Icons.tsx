import React from 'react';

export type IconName = 'menu' | 'x' | 'plus' | 'up' | 'mic' | 'copy' | 'speak' | 'share' | 'refresh';

export const Icon: React.FC<{ name: IconName }> = ({ name }) => {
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
      {name === 'speak' && (
        <>
          <path d="M11 5 6 9H2v6h4l5 4V5z" />
          <path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14" />
        </>
      )}
      {name === 'share' && (
        <>
          <circle cx="18" cy="5" r="3" />
          <circle cx="6" cy="12" r="3" />
          <circle cx="18" cy="19" r="3" />
          <path d="m8.7 10.7 6.6-4.4M8.7 13.3l6.6 4.4" />
        </>
      )}
      {name === 'refresh' && (
        <>
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <path d="M21 3v6h-6" />
        </>
      )}
    </svg>
  );
};
