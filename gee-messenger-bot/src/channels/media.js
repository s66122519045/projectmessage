const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

/** Turn a fetch Response holding an image into a Claude image source ({media_type, data}). */
export async function readImage(res) {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let type = (res.headers.get("content-type") || "").split(";")[0].trim();
  if (!IMAGE_TYPES.includes(type)) type = "image/jpeg";
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 5 * 1024 * 1024) throw new Error("image larger than 5 MB");
  return { media_type: type, data: buf.toString("base64") };
}
