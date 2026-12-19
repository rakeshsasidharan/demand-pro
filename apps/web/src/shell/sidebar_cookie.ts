/** The cookie the registry sidebar writes whenever it opens or collapses. */
export const SIDEBAR_COOKIE_NAME = 'sidebar_state';

/**
 * The saved open state from the `sidebar_state` cookie; open when there is none. The registry
 * SidebarProvider writes the cookie but leaves reading it to the app, through `defaultOpen`.
 */
export function readSidebarCookie(cookie: string = document.cookie): boolean {
  const entry = cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SIDEBAR_COOKIE_NAME}=`));
  return entry?.slice(SIDEBAR_COOKIE_NAME.length + 1) !== 'false';
}
