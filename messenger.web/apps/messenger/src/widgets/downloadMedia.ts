import type { HttpClient } from "@dio/messenger-core";

export async function downloadMedia(
  http: HttpClient,
  assetId: string,
  filename: string,
  signal: AbortSignal,
) {
  const asset = await http.request<Blob>("/v1/media/" + assetId + "/content", {
    responseType: "blob",
    timeoutMs: 90_000,
    signal,
  });
  signal.throwIfAborted();
  const url = URL.createObjectURL(asset);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
