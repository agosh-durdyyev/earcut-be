import PDFDocument from "pdfkit";
import type { invoiceData } from "./offers.js";

// Proforma invoice for an awarded brand deal: Earcut bills the brand for the artist's fee plus Earcut's share.
// Demo deals carry a DEMO watermark and say so in the footer.

type Data = NonNullable<Awaited<ReturnType<typeof invoiceData>>>;
const GREEN = "#4f7f2e", INK = "#1e1f1c", MUTED = "#6b6a66", LINE = "#dddcd8";

// The built-in Helvetica only covers Latin-1: fold ă ș ț ł … to plain letters so names never print as garbage.
const latin1 = (v: string) => v.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x00-\xff€–—‘’“”…·]/g, "?");

export function invoicePdf(d: Data): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 56, info: { Title: `Earcut invoice ${d.number}`, Author: "Earcut" } });
    const text = doc.text.bind(doc);
    doc.text = ((t: unknown, ...rest: unknown[]) => (text as (...a: unknown[]) => PDFKit.PDFDocument)(typeof t === "string" ? latin1(t) : t, ...rest)) as typeof doc.text;
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    const money = (n: number) => `${d.currency} ${n.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const W = doc.page.width - 112;

    if (d.demo) doc.save().rotate(-30, { origin: [300, 420] }).fontSize(110).fillColor("#000", 0.05).text("DEMO", 80, 360, { width: 500, align: "center" }).restore();

    doc.fillColor(INK, 1).font("Helvetica-Bold").fontSize(24).text("Earcut", 56, 56);
    doc.font("Helvetica").fontSize(9).fillColor(MUTED).text("Short videos built around your song · earcut.com", 56, 86);
    doc.font("Helvetica-Bold").fontSize(20).fillColor(INK).text("Proforma invoice", 56, 56, { width: W, align: "right" });
    doc.font("Helvetica").fontSize(10).fillColor(MUTED)
      .text(`No. ${d.number}`, 56, 84, { width: W, align: "right" })
      .text(`Date ${d.date.toISOString().slice(0, 10)}`, { width: W, align: "right" });

    let y = 140;
    doc.moveTo(56, y).lineTo(56 + W, y).strokeColor(LINE).stroke();
    y += 18;
    const col = (label: string, lines: string[], x: number) => {
      doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED).text(label.toUpperCase(), x, y, { characterSpacing: 1 });
      doc.font("Helvetica").fontSize(11).fillColor(INK);
      lines.forEach((l, i) => doc.text(l, x, y + 16 + i * 15, { width: W / 3 - 10 }));
    };
    const billing = [d.brandBilling?.address, d.brandBilling?.vatId && `VAT ${d.brandBilling.vatId}`].filter((l): l is string => !!l);
    col("Bill to", [d.brand, ...(d.brandAccount && d.brandAccount !== d.brand ? [d.brandAccount] : []), ...billing].slice(0, 4), 56);
    col("Artist", [d.artist, ...(d.payee ? [`Paid to ${d.payee}`] : [])], 56 + W / 3);
    col("Campaign", [d.product, `${d.details.deliverables ?? 1} videos${d.details.deadline ? `, by ${d.details.deadline}` : ""}`], 56 + (2 * W) / 3);

    y += 92;
    doc.rect(56, y, W, 26).fill("#f3f2ee");
    doc.font("Helvetica-Bold").fontSize(9).fillColor(MUTED).text("DESCRIPTION", 68, y + 9).text("AMOUNT", 56, y + 9, { width: W - 12, align: "right" });
    y += 36;
    const row = (label: string, sub: string, amount: string) => {
      doc.font("Helvetica").fontSize(11).fillColor(INK).text(label, 68, y, { width: W - 160 });
      if (sub) doc.fontSize(9).fillColor(MUTED).text(sub, 68, y + 15, { width: W - 160 });
      doc.fontSize(11).fillColor(INK).text(amount, 56, y, { width: W - 12, align: "right" });
      y += sub ? 54 : 28;
      doc.moveTo(56, y - 8).lineTo(56 + W, y - 8).strokeColor(LINE).stroke();
    };
    row(`Artist fee: ${d.artist}`, `${d.details.deliverables ?? 1} short videos featuring ${d.product}. Usage: ${d.details.usage ?? "organic posts"}.`, money(d.artistFee));
    row(`Earcut platform fee (${Math.round(d.feeRate * 100)}%)`, "Video production, AI shots, labelling and campaign management.", money(d.earcutFee));

    y += 8;
    doc.font("Helvetica-Bold").fontSize(13).fillColor(INK).text("Total due", 56, y, { width: W - 140, align: "right" });
    doc.fillColor(GREEN).text(money(d.total), 56, y, { width: W - 12, align: "right" });

    if (d.split.length) {
      y += 44;
      doc.font("Helvetica-Bold").fontSize(9).fillColor(MUTED).text("ARTIST FEE SPLIT (AS AGREED BY THE MEMBERS)", 56, y, { characterSpacing: 1 });
      y += 16;
      for (const m of d.split) {
        doc.font("Helvetica").fontSize(10).fillColor(INK).text(`${m.name}${m.role ? `, ${m.role}` : ""} · ${m.share}%`, 68, y, { width: W - 160 });
        doc.text(money(m.amount), 56, y, { width: W - 12, align: "right" });
        y += 15;
      }
      y -= 14;
    }

    y += 50;
    doc.font("Helvetica-Bold").fontSize(9).fillColor(MUTED).text("DISCLOSURE", 56, y, { characterSpacing: 1 });
    doc.font("Helvetica").fontSize(10).fillColor(INK).text("Every video is marked as a paid partnership on screen and with #ad in the caption. AI-generated shots are labelled.", 56, y + 14, { width: W });

    doc.font("Helvetica").fontSize(8).fillColor(MUTED).text(
      d.demo ? "Demo invoice generated from Earcut's demo accounts. Not a tax document; no payment is due." : "Proforma invoice. Payment terms and tax details are confirmed when the deal is signed.",
      56, doc.page.height - 80, { width: W, align: "center" });
    doc.end();
  });
}
