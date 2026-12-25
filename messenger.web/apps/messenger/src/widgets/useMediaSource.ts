import type { components } from "@dio/messenger-core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useRuntime } from "../app/providers/RuntimeProvider.js";

const MAX_BLOB_URL_CACHE = 150;

interface BlobUrlCacheEntry {
  blob: Blob;
  url: string;
  refCount: number;
}

const blobUrlCache = new Map<string, BlobUrlCacheEntry>();

function touchBlobEntry(key: string, entry: BlobUrlCacheEntry): void {
  blobUrlCache.delete(key);
  blobUrlCache.set(key, entry);
}

function evictBlobEntries(protect?: BlobUrlCacheEntry): void {
  if (blobUrlCache.size <= MAX_BLOB_URL_CACHE) return;
  for (const [key, entry] of blobUrlCache) {
    if (blobUrlCache.size <= MAX_BLOB_URL_CACHE) break;
    if (entry !== protect && entry.refCount <= 0) {
      blobUrlCache.delete(key);
      URL.revokeObjectURL(entry.url);
    }
  }
}

function getOrCreateBlobEntry(key: string, blob: Blob): BlobUrlCacheEntry {
  const existing = blobUrlCache.get(key);
  if (existing && existing.blob === blob) {
    touchBlobEntry(key, existing);
    return existing;
  }
  if (existing && existing.refCount <= 0) {
    blobUrlCache.delete(key);
    URL.revokeObjectURL(existing.url);
  }
  const entry: BlobUrlCacheEntry = {
    blob,
    url: URL.createObjectURL(blob),
    refCount: 0,
  };
  blobUrlCache.set(key, entry);
  evictBlobEntries(entry);
  return entry;
}

function acquireBlobEntry(key: string, blob: Blob): BlobUrlCacheEntry {
  const entry = getOrCreateBlobEntry(key, blob);
  entry.refCount += 1;
  evictBlobEntries(entry);
  return entry;
}

function releaseBlobEntry(key: string, entry: BlobUrlCacheEntry): void {
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.refCount === 0) {
    if (blobUrlCache.get(key) !== entry) {
      URL.revokeObjectURL(entry.url);
    } else {
      evictBlobEntries();
    }
  }
}

export function requiresMediaProxy(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    (window.location.protocol === "https:" ||
      (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
        url.hostname !== window.location.hostname))
  );
}

export function useMediaSource(
  assetId: string,
  mode: "visual" | "all" | "metadata" = "metadata",
) {
  const { http, media, accountKey } = useRuntime();
  const localSource = assetId ? media?.getPreviewUrl(assetId) : undefined;
  const readyAsset = assetId ? media?.getReadyAsset(assetId) : undefined;
  const metadata = useQuery({
    queryKey: ["media-metadata", accountKey, assetId],
    enabled: !!http && !!assetId,
    staleTime: 30_000,
    placeholderData: () =>
      readyAsset as components["schemas"]["MediaAssetDTO"] | undefined,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "uploaded" || status === "scanning" ? 3_000 : false;
    },
    queryFn: () =>
      http!.get<components["schemas"]["MediaAssetDTO"]>("/v1/media/" + assetId),
  });
  const asset = metadata.data;
  // MOV uploads predating server-side detection have a generic MIME type.
  const contentType =
    asset?.contentType === "application/octet-stream" && /\.mov$/i.test(asset.filename)
      ? "video/quicktime"
      : asset?.contentType;
  const [failedThumbnail, setFailedThumbnail] = useState<string>();
  const thumbnail =
    mode === "visual" && !!asset?.hasThumbnail && failedThumbnail !== assetId;
  const role = thumbnail
    ? "thumbnail"
    : contentType === "video/quicktime"
      ? "preview"
      : "original";
  const localPreview = role === "original" ? localSource : undefined;
  const image = contentType?.startsWith("image/");
  const loadSource =
    mode === "all" ||
    (mode === "visual" && (image || contentType?.startsWith("video/")));
  const access = useQuery({
    queryKey: ["media-access", accountKey, assetId, role],
    enabled:
      !!http && !!assetId && !localPreview && !!loadSource && asset?.status === "ready",
    staleTime: (query) => {
      const expiration = query.state.data?.expiresAt;
      return expiration
        ? Math.max(0, Date.parse(expiration) - query.state.dataUpdatedAt - 5_000)
        : 0;
    },
    queryFn: () =>
      http!.post<components["schemas"]["MediaAccessDTO"]>(
        "/v1/media/" + assetId + "/access",
        { role },
      ),
  });
  const signed = access.data?.url;
  const url = signed && URL.canParse(signed) ? new URL(signed) : null;
  const proxy = !!url && requiresMediaProxy(url);
  const binaryCacheMs = thumbnail ? 5 * 60_000 : 2 * 60_000;
  const binary = useQuery({
    queryKey: ["media-content", accountKey, assetId, role],
    enabled:
      !!http &&
      !localPreview &&
      proxy &&
      !!loadSource &&
      (mode === "all" || !!image || thumbnail),
    staleTime: binaryCacheMs,
    gcTime: binaryCacheMs,
    retry: false,
    queryFn: ({ signal }) =>
      http!.request<Blob>(
        "/v1/media/" +
          assetId +
          "/content" +
          (role === "original" ? "" : "?role=" + role),
        {
        responseType: "blob",
        timeoutMs: 90_000,
        signal,
      }),
  });
  const cacheKey = accountKey && assetId ? `${accountKey}:${assetId}:${role}` : "";
  const blob = proxy ? binary.data : undefined;
  const cachedBlobUrl =
    cacheKey && blob ? getOrCreateBlobEntry(cacheKey, blob).url : undefined;
  useEffect(() => {
    if (!cacheKey || !blob) return;
    const entry = acquireBlobEntry(cacheKey, blob);
    return () => {
      releaseBlobEntry(cacheKey, entry);
    };
  }, [cacheKey, blob]);
  const failed = access.isError || (proxy && binary.isError);
  useEffect(() => {
    if (thumbnail && failed) setFailedThumbnail(assetId);
  }, [thumbnail, failed, assetId]);
  return {
    metadata,
    contentType,
    thumbnail,
    rejectThumbnail: () => setFailedThumbnail(assetId),
    source: localPreview ?? (proxy ? cachedBlobUrl : url?.href),
    sourceError: !localPreview && !thumbnail && failed,
  };
}
