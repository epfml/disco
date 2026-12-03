import type { Task } from "#task/task";

/**
 * Link to share a private task, pointing to its page on the given webapp.
 *
 * The token is in the fragment, which browsers never send to any server, so
 * that it stays out of their logs.
 */
export function privateTaskLink(webapp: URL, id: Task.ID, token: string): URL {
  const link = new URL(`/${encodeURIComponent(id)}`, webapp);
  link.hash = new URLSearchParams({ token }).toString();
  return link;
}

/** Token carried by the fragment of a private task's link, if any */
export function tokenFromHash(hash: string): string | undefined {
  return new URLSearchParams(hash.replace(/^#/, "")).get("token") ?? undefined;
}

/** ID and token of the task that a link from {@link privateTaskLink} gives */
export function parsePrivateTaskLink(link: URL): {
  id: Task.ID;
  token: string;
} {
  const encodedID = /^\/([^/]+)$/.exec(link.pathname)?.[1];
  const token = tokenFromHash(link.hash);
  // the link isn't in the message, as it holds the token
  if (encodedID === undefined || token === undefined)
    throw new Error("not a private task link");

  return { id: decodeURIComponent(encodedID), token };
}
