export function ImageThumbnailLoading() {
  return (
    <span className="pointer-events-none absolute inset-0 grid place-items-center">
      <svg viewBox="0 0 20 20" className="size-5 text-ring" fill="currentColor" aria-hidden="true">
        <circle cx="10" cy="10" r="8" className="opacity-20" />
        <path d="M10 10V2a8 8 0 0 1 8 8Z" className="origin-center motion-safe:animate-spin" />
      </svg>
    </span>
  );
}
