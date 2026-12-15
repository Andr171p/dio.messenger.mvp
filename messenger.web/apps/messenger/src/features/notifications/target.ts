// Capture the original target before the router redirects to sign-in.
const query = new URLSearchParams(location.search);
let target =
  query.has("notification") || query.has("conversation")
    ? {
        conversation: query.get("notification") ?? query.get("conversation"),
        message: query.get("message"),
      }
    : null;

export function takeTarget() {
  const result = target;
  target = null;
  if (result) history.replaceState(history.state, "", location.pathname);
  return result;
}
