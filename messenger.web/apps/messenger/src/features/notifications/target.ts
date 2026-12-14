// Capture the original target before the router redirects to sign-in.
const query = new URLSearchParams(location.search);
let target = query.has("notification")
  ? {
      conversation: query.get("notification"),
      message: query.get("message"),
    }
  : null;

export function takeTarget() {
  const result = target;
  target = null;
  if (result) history.replaceState(history.state, "", location.pathname);
  return result;
}
