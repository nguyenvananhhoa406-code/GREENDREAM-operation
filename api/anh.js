// Lấy ảnh món từ CDN của Grab rồi trả lại cùng tên miền với app,
// để trang vẽ được ảnh vào hoá đơn (Grab chặn vẽ ảnh của họ từ trang khác).
// Chỉ nhận ảnh từ food-cms.grab.com, không làm proxy cho chỗ nào khác.
export default async function handler(req, res) {
  const u = String((req.query && req.query.u) || "");
  let url;
  try {
    url = new URL(u);
  } catch (e) {
    res.status(400).json({ error: "thiếu u" });
    return;
  }
  if (url.protocol !== "https:" || url.hostname !== "food-cms.grab.com") {
    res.status(400).json({ error: "chỉ nhận ảnh food-cms.grab.com" });
    return;
  }
  try {
    const r = await fetch(url.toString());
    const type = r.headers.get("content-type") || "";
    if (!r.ok || !type.startsWith("image/")) {
      res.status(502).json({ error: "không lấy được ảnh" });
      return;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader("content-type", type);
    res.setHeader("cache-control", "public, max-age=604800, immutable");
    res.status(200).send(buf);
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e) });
  }
}
