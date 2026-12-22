// Trạm trung gian giữa app và Google Sheet chấm công.
// Web gọi vào đây; URL Apps Script và token bí mật chỉ nằm trong biến môi trường Vercel.
//
//   POST /api/sheet {action:"dangnhap", taiKhoan, matKhau} → kiểm tra ở sheet, trả "phiên" có chữ ký (7 ngày)
//   Mọi yêu cầu khác phải gửi kèm header  x-phien: <phiên>
//   GET  /api/sheet?action=toi        → kiểm tra phiên còn hợp lệ + gia hạn (người bị xoá khỏi sheet thì bị đẩy ra)
//   GET  /api/sheet?action=nhansu     → danh sách nhân sự (nhân viên thường không thấy lương người khác)
//   GET  /api/sheet?action=lich&ten=… → lịch của một người (nhân viên thường chỉ xem được của mình)
//   GET  /api/sheet?action=lichtong   → lịch tổng
//   POST /api/sheet {action:"ca"}     → ghi / cập nhật một ca (nhân viên thường chỉ chấm cho chính mình)
//   POST /api/sheet {action:"phieu"}  → ghi một cữ sơ chế
//   GET  /api/sheet?action=ranh&ten=… → lịch rảnh đã gửi của một người (nhân viên thường chỉ xem của mình)
//   POST /api/sheet {action:"ranh", ten, ds:[{ngay, ca:[…]}]} → gửi lịch rảnh (nhân viên thường chỉ gửi cho mình)
//
// Biến môi trường: SHEET_WEBHOOK_URL, SHEET_TOKEN (bắt buộc), SESSION_SECRET (nên có; không có thì dùng SHEET_TOKEN).
import crypto from "node:crypto";

const HAN_PHIEN = 7 * 24 * 3600 * 1000;
const QL = "Quản lý";
const khoa = (s) => String(s || "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");

function ky(bimat, duLieu) {
  return crypto.createHmac("sha256", bimat).update(duLieu).digest("base64url");
}
export function taoPhien(bimat, nv) {
  const tai = b64(JSON.stringify({ ten: nv.ten, quyen: nv.quyen === QL ? QL : "Nhân viên", exp: Date.now() + HAN_PHIEN }));
  return tai + "." + ky(bimat, tai);
}
export function docPhien(bimat, phien) {
  const [tai, chuKy] = String(phien || "").split(".");
  if (!tai || !chuKy) return null;
  const a = Buffer.from(ky(bimat, tai)), b = Buffer.from(chuKy);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(tai, "base64url").toString("utf8"));
    return p && p.ten && p.exp > Date.now() ? p : null;
  } catch (e) {
    return null;
  }
}

async function goiScript(url, token, { get, post }) {
  const r = get
    ? await fetch(`${url}?token=${encodeURIComponent(token)}&` + new URLSearchParams(get), { redirect: "follow" })
    : await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, ...post }),
        redirect: "follow",
      });
  const txt = await r.text();
  let data;
  try {
    data = JSON.parse(txt);
  } catch (e) {
    // Apps Script trả HTML khi URL sai hoặc chưa đặt quyền "Bất kỳ ai".
    const err = new Error("Apps Script không trả JSON. Kiểm tra lại URL /exec và quyền truy cập của bản triển khai.");
    err.code = 502;
    throw err;
  }
  if (!r.ok || data.ok === false) {
    const err = new Error(data.error || "Lỗi Google Sheet");
    err.code = r.ok ? 400 : r.status;
    throw err;
  }
  return data;
}

export default async function handler(req, res) {
  const url = process.env.SHEET_WEBHOOK_URL;
  const token = process.env.SHEET_TOKEN;
  const bimat = process.env.SESSION_SECRET || token;
  res.setHeader("cache-control", "no-store");
  if (!url || !token) {
    res.status(500).json({
      error: "Chưa cấu hình SHEET_WEBHOOK_URL hoặc SHEET_TOKEN trong Vercel (Settings → Environment Variables)",
    });
    return;
  }

  try {
    const body = req.method === "POST" ? req.body || {} : {};

    /* ---- Đăng nhập: không cần phiên ---- */
    if (req.method === "POST" && body.action === "dangnhap") {
      const taiKhoan = String(body.taiKhoan || "").slice(0, 60);
      const matKhau = String(body.matKhau || "").slice(0, 100);
      if (!taiKhoan || !matKhau) {
        res.status(400).json({ error: "Nhập tài khoản và mật khẩu" });
        return;
      }
      const d = await goiScript(url, token, { post: { action: "dangnhap", taiKhoan, matKhau } });
      res.status(200).json({ ok: true, phien: taoPhien(bimat, d.nv), nv: d.nv });
      return;
    }

    /* ---- Mọi thứ khác: phải có phiên ---- */
    const ai = docPhien(bimat, req.headers["x-phien"]);
    if (!ai) {
      res.status(401).json({ error: "Chưa đăng nhập hoặc phiên đã hết hạn", canDangNhap: true });
      return;
    }
    const laQL = ai.quyen === QL;

    if (req.method === "GET") {
      const a = req.query && req.query.action;
      if (a === "toi" || a === "nhansu") {
        const d = await goiScript(url, token, { get: { action: "nhansu" } });
        const ds = d.nhanSu || [];
        const toi = ds.find((p) => khoa(p.ten) === khoa(ai.ten) && p.coTaiKhoan);
        if (!toi) {
          res.status(401).json({ error: "Tài khoản không còn trong sheet Nhân sự", canDangNhap: true });
          return;
        }
        if (a === "toi") {
          res.status(200).json({ ok: true, nv: { ten: toi.ten, quyen: toi.quyen, vaiTro: toi.vaiTro, loai: toi.loai },
                                 phien: taoPhien(bimat, toi) });
          return;
        }
        const nhanSu = laQL ? ds : ds.map((p) => (khoa(p.ten) === khoa(ai.ten) ? p : { ...p, luong: 0, sdt: "" }));
        res.status(200).json({ ok: true, nhanSu });
        return;
      }
      if (a === "lich") {
        const ten = String(req.query.ten || "").slice(0, 80);
        if (!ten) {
          res.status(400).json({ error: "Thiếu tên nhân viên" });
          return;
        }
        if (!laQL && khoa(ten) !== khoa(ai.ten)) {
          res.status(403).json({ error: "Chỉ xem được lịch của mình" });
          return;
        }
        res.status(200).json(await goiScript(url, token, { get: { action: "lich", ten } }));
        return;
      }
      if (a === "ranh") {
        const ten = String(req.query.ten || "").slice(0, 80);
        if (!ten || (!laQL && khoa(ten) !== khoa(ai.ten))) {
          res.status(403).json({ error: "Chỉ xem được lịch rảnh của mình" });
          return;
        }
        res.status(200).json(await goiScript(url, token, { get: { action: "ranh", ten } }));
        return;
      }
      if (a === "ranhtat") {
        /* Lịch rảnh của mọi người trong một khoảng ngày: chỉ quản lý xem. */
        const tu = String(req.query.tu || ""), den = String(req.query.den || "");
        if (!laQL) {
          res.status(403).json({ error: "Chỉ quản lý xem được lịch rảnh của mọi người" });
          return;
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(tu) || !/^\d{4}-\d{2}-\d{2}$/.test(den)) {
          res.status(400).json({ error: "Ngày không hợp lệ" });
          return;
        }
        res.status(200).json(await goiScript(url, token, { get: { action: "ranhtat", tu, den } }));
        return;
      }
      if (a === "lichtong") {
        res.status(200).json(await goiScript(url, token, { get: { action: "lichtong" } }));
        return;
      }
      res.status(400).json({ error: "GET chỉ hỗ trợ action=toi, nhansu, lich, lichtong, ranh hoặc ranhtat" });
      return;
    }

    if (req.method === "POST") {
      const { action, ca, phieu } = body;
      if (action === "ca") {
        if (!ca || (!laQL && khoa(ca.nhanVien) !== khoa(ai.ten))) {
          res.status(403).json({ error: "Chỉ chấm công được cho chính mình" });
          return;
        }
        res.status(200).json(await goiScript(url, token, { post: { action, ca, quanLy: laQL } }));
        return;
      }
      if (action === "xoaca") {
        const id = String(body.id || "").slice(0, 40);
        const nhanVien = laQL ? String(body.nhanVien || "").slice(0, 80) : ai.ten;
        if (!id || !nhanVien) {
          res.status(400).json({ error: "Thiếu mã ca" });
          return;
        }
        res.status(200).json(await goiScript(url, token, { post: { action, id, nhanVien, quanLy: laQL } }));
        return;
      }
      if (action === "ranh") {
        const ten = String(body.ten || "").slice(0, 80);
        const ds = Array.isArray(body.ds) ? body.ds.slice(0, 62) : [];
        if (!ten || (!laQL && khoa(ten) !== khoa(ai.ten))) {
          res.status(403).json({ error: "Chỉ gửi được lịch rảnh của mình" });
          return;
        }
        const sach = ds
          .filter((x) => x && /^\d{4}-\d{2}-\d{2}$/.test(String(x.ngay || "")))
          .map((x) => ({
            ngay: String(x.ngay),
            ca: (Array.isArray(x.ca) ? x.ca : []).slice(0, 10).map((c) => String(c).slice(0, 30)),
            ghiChu: String(x.ghiChu || "").slice(0, 200),
          }));
        if (!sach.length) {
          res.status(400).json({ error: "Không có ngày nào hợp lệ" });
          return;
        }
        res.status(200).json(await goiScript(url, token, { post: { action, ten, ds: sach } }));
        return;
      }
      if (action === "phieu") {
        res.status(200).json(await goiScript(url, token, { post: { action, phieu } }));
        return;
      }
      res.status(400).json({ error: "action phải là 'dangnhap', 'ca', 'xoaca', 'phieu' hoặc 'ranh'" });
      return;
    }

    res.status(405).json({ error: "method not allowed" });
  } catch (e) {
    res.status(e.code && e.code >= 400 && e.code < 600 ? e.code : 500).json({ error: String((e && e.message) || e) });
  }
}
