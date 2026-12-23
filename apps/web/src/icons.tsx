/** Solid icons on a 24 by 24 grid, one for each part of the system. Holes are cut with the even-odd rule. */
export const ICONS = {
  grid: <path d="M14 1 3.5 14H10l-1 9L20.5 9.5H13Z" />,
  solar: <path d="M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10ZM10.8 1h2.4v4h-2.4ZM10.8 19h2.4v4h-2.4ZM1 10.8h4v2.4H1ZM19 10.8h4v2.4h-4ZM3.4 5.1l1.7-1.7 2.8 2.8-1.7 1.7ZM16.1 17.8l1.7-1.7 2.8 2.8-1.7 1.7ZM5.1 20.6l-1.7-1.7 2.8-2.8 1.7 1.7ZM17.8 7.9l-1.7-1.7 2.8-2.8 1.7 1.7Z" />,
  battery: <path d="M9 1h6v2.5h3V23H6V3.5h3ZM8.2 5.7v15.1h7.6V5.7ZM9.6 16h4.8v3.4H9.6ZM9.6 11.2h4.8v3.4H9.6Z" />,
  ev: <path d="M6 4h12l2.5 7 1.5 1.5V19h-2v2.5h-3.5V19h-9v2.5H4V19H2v-6.5L3.5 11ZM7.5 6.2 5.8 11h12.4l-1.7-4.8ZM4.5 13.7v2.4h3.2v-2.4ZM16.3 13.7v2.4h3.2v-2.4Z" />,
  night: <path d="M20.5 15.2A9 9 0 0 1 8.8 3.5a9 9 0 1 0 11.7 11.7Z" />,
  house: <path d="M12 2 1 12h3v10h6v-7h4v7h6V12h3Z" />,
};

/** Which way energy went, on a grid of 16 by 16. */
export const ARROWS = {
  right: <path d="M1 8h13M9 3l5 5-5 5" />,
  left: <path d="M15 8H2M7 3 2 8l5 5" />,
  down: <path d="M8 1v13M3 9l5 5 5-5" />,
  up: <path d="M8 15V2M3 7l5-5 5 5" />,
};
