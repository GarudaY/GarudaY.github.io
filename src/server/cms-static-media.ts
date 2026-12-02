import snapshot from "@/content/cms-static-snapshot.json";
import type { ImageAsset } from "@/types/content";

export function snapshotMediaUrl(source: string) {
  const local = (snapshot.media as Record<string, string>)[source];
  if (!local)
    throw new Error("A published CMS image is missing from the static export");
  return local;
}

export function snapshotImage(image: ImageAsset): ImageAsset {
  return { ...image, src: snapshotMediaUrl(image.src) };
}
