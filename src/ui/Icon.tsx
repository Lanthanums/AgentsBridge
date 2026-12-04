import React from "react";

export function Icon({ name }: { name: string }) {
  const paths: Record<string, React.ReactNode> = {
    brand: (
      <>
        <path d="M8 8 16 16M16 8l-8 8" />
        <circle cx="7" cy="7" r="3" />
        <circle cx="17" cy="7" r="3" />
        <circle cx="7" cy="17" r="3" />
        <circle cx="17" cy="17" r="3" />
      </>
    ),
    grip: (
      <>
        <path d="M8 5h.01M16 5h.01M8 12h.01M16 12h.01M8 19h.01M16 19h.01" />
      </>
    ),
    dock: (
      <>
        <path d="M20 4v16M4 12h11m-4-4 4 4-4 4" />
      </>
    ),
    chevron: <path d="m6 9 6 6 6-6" />,
    minimize: <path d="M5 12h14" />,
    shrink: (
      <>
        <path d="M3 3l6 6M9 4v5H4M21 21l-6-6M15 20v-5h5" />
      </>
    ),
    expand: (
      <>
        <path d="M8 3H3v5M16 21h5v-5M3 3l6 6M21 21l-6-6" />
      </>
    ),
    stop: <rect x="6" y="6" width="12" height="12" rx="2" />,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    plus: <path d="M12 5v14M5 12h14" />,
    arrow: <path d="M7 17 17 7M7 7h10v10" />,
    check: <path d="m5 12 4 4L19 6" />,
    copy: (
      <>
        <rect x="8" y="8" width="12" height="12" rx="2" />
        <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
      </>
    ),
    history: (
      <>
        <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
        <path d="M3 3v5h5M12 7v5l3 2" />
      </>
    ),
    info: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 11v6M12 7h.01" />
      </>
    ),
    send: (
      <>
        <path d="m22 2-7 20-4-9-9-4Z" />
        <path d="M22 2 11 13" />
      </>
    ),
    edit: (
      <>
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z" />
      </>
    ),
    folder: (
      <path d="M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    ),
    user: (
      <>
        <circle cx="12" cy="8" r="3" />
        <path d="M5 20v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2" />
      </>
    ),
    mail: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="3" />
        <path d="m4 7 8 6 8-6" />
      </>
    ),
    file: <path d="M13 3H5v18h14V9zM13 3v6h6" />,
    plug: <path d="M9 3v4m6-4v4M7 7h10v3a5 5 0 0 1-10 0Zm5 8v5h4" />,
    warning: <path d="M12 3 2.8 20h18.4ZM12 9v4m0 3h.01" />,
    error: <path d="M12 6v7m0 4h.01" />,
    settings: <path d="M4 7h16M4 17h16M8 4v6m8 4v6" />,
  };
  return (
    <svg
      viewBox="0 0 24 24"
      fill={name === "stop" ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name] || <path d="M5 12h14" />}
    </svg>
  );
}
