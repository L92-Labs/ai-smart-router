import type { ReactNode, SVGProps } from "react";

export type RouterIconName =
  | "activity"
  | "adaptive"
  | "audit"
  | "check"
  | "chevron"
  | "close"
  | "code"
  | "copy"
  | "experiments"
  | "lock"
  | "next"
  | "overview"
  | "previous"
  | "project"
  | "refresh"
  | "routing"
  | "search"
  | "settings";

const paths: Record<RouterIconName, ReactNode> = {
  activity: <><path d="M4 19V9" /><path d="M10 19V5" /><path d="M16 19v-7" /><path d="M22 19H2" /></>,
  adaptive: <><path d="M4 17 9 12l4 3 7-8" /><path d="M15 7h5v5" /></>,
  audit: <><path d="M9 11h6" /><path d="M9 15h4" /><path d="M7 3h8l4 4v14H5V3h2Z" /><path d="M15 3v5h4" /></>,
  check: <path d="m5 12 4 4L19 6" />,
  chevron: <path d="m9 18 6-6-6-6" />,
  close: <><path d="m6 6 12 12" /><path d="m18 6-12 12" /></>,
  code: <><path d="m8 9-3 3 3 3" /><path d="m16 9 3 3-3 3" /><path d="m14 5-4 14" /></>,
  copy: <><rect width="13" height="13" x="9" y="9" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>,
  experiments: <><path d="M9 3h6" /><path d="M10 9V3" /><path d="M14 9V3" /><path d="m8 9-4 9a2 2 0 0 0 2 3h12a2 2 0 0 0 2-3l-4-9Z" /><path d="M7 16h10" /></>,
  lock: <><rect width="16" height="12" x="4" y="10" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></>,
  next: <><path d="m9 18 6-6-6-6" /><path d="M4 12h11" /></>,
  overview: <><rect width="7" height="7" x="3" y="3" rx="1" /><rect width="7" height="7" x="14" y="3" rx="1" /><rect width="7" height="7" x="3" y="14" rx="1" /><rect width="7" height="7" x="14" y="14" rx="1" /></>,
  previous: <><path d="m15 18-6-6 6-6" /><path d="M20 12H9" /></>,
  project: <><path d="M3 7h18" /><path d="M5 7V5a2 2 0 0 1 2-2h3l2 2h5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Z" /></>,
  refresh: <><path d="M20 7h-5V2" /><path d="M20 7a9 9 0 1 0 1 8" /></>,
  routing: <><path d="M4 7h11" /><path d="m12 4 3 3-3 3" /><path d="M20 17H9" /><path d="m12 14-3 3 3 3" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.4 1v.1H9.6V21a1.7 1.7 0 0 0-1.08-1.6 1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.15 15a1.7 1.7 0 0 0-1.6-1H2.4v-4h.15a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 8.52 4a1.7 1.7 0 0 0 1.08-1.6V2.3h4v.1A1.7 1.7 0 0 0 15 4a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 9c.24.61.83 1 1.5 1h.1v4h-.1c-.67 0-1.26.39-1.5 1Z" /></>,
};

export function RouterIcon({ name, size = 18, ...props }: { name: RouterIconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height={size}
      viewBox="0 0 24 24"
      width={size}
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      {...props}
    >
      {paths[name]}
    </svg>
  );
}
