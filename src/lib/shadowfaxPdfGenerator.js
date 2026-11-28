import PDFDocument from "pdfkit";
import { getCode128Modules } from "./code128.js";

function drawBarcode(doc, text, x, y, width, height) {
  const modules = getCode128Modules(String(text || "").trim());
  if (!modules || modules.length === 0) return;
  const barWidth = width / modules.length;
  doc.save();
  doc.fillColor("#000000");
  for (let i = 0; i < modules.length; i++) {
    if (modules[i] === "1") {
      doc.rect(x + i * barWidth, y, barWidth, height).fill();
    }
  }
  doc.restore();
}

export async function generateShadowfaxPdfLabel({ order, waybill, store = {} }) {
  return new Promise((resolve, reject) => {
    try {
      const awb = String(waybill || order.shadowfaxAwb || order.shipping?.waybill || "").trim();
      const orderNumber = String(order.orderNumber || order._id.toString().slice(-8).toUpperCase()).trim();

      const custName = order.customer?.name || "Customer";
      const custPhone = order.customer?.phone || "";
      const custAddress1 = order.shippingAddress?.line1 || "";
      const custAddress2 = order.shippingAddress?.line2 || "";
      const custCity = order.shippingAddress?.city || "";
      const custState = order.shippingAddress?.state || "";
      const custPincode = order.shippingAddress?.pincode || "";

      const sellerName = store.pickupName || store.name || "SmartOdisha Seller";
      const sellerPhone = store.pickupPhone || store.phone || "";
      const sellerAddress = store.pickupAddress?.line1 || store.pickupAddress?.addressLine1 || store.address?.line1 || "Warehouse";
      const sellerCity = store.pickupAddress?.city || store.address?.city || "Odisha";
      const sellerPincode = store.pickupAddress?.pincode || store.address?.pincode || "";

      const isCod = order.paymentMethod === "COD";
      const codCollectible = isCod ? Number(order.codDueAmount || order.totalEstimate || 0) : 0;

      const doc = new PDFDocument({
        size: [283.46, 425.2],
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        info: {
          Title: `Shadowfax Shipping Label - ${awb}`,
          Author: "Shadowfax Logistics",
          Subject: "Shipping Label"
        }
      });

      const chunks = [];
      doc.on("data", (c) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      const left = 8;
      const top = 8;
      const width = 267.46;
      const height = 409.2;
      const right = left + width;

      doc.lineWidth(1.5).strokeColor("#000000").rect(left, top, width, height).stroke();

      // Header
      doc.fillColor("#0f172a").rect(left + 2, top + 2, 108, 22).fill();
      doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(11).text("SHADOWFAX", left + 8, top + 7);
      doc.fillColor("#000000").font("Helvetica-Bold").fontSize(9).text("EXPRESS", left + 116, top + 8);
      doc.font("Helvetica-Bold").fontSize(11).text(isCod ? "COD" : "PREPAID", left, top + 7, { width: width - 8, align: "right" });

      let currentY = top + 28;
      doc.lineWidth(1).moveTo(left, currentY).lineTo(right, currentY).stroke();

      if (awb) {
        drawBarcode(doc, awb, left + 18, currentY + 6, width - 36, 42);
        doc.font("Helvetica-Bold").fontSize(11).fillColor("#000000").text(awb, left, currentY + 50, { width, align: "center" });
      }
      currentY += 66;

      doc.lineWidth(1).moveTo(left, currentY).lineTo(right, currentY).stroke();

      // Deliver To
      doc.font("Helvetica-Bold").fontSize(8).text("DELIVER TO:", left + 8, currentY + 6);
      doc.font("Helvetica-Bold").fontSize(11).text(custName, left + 8, currentY + 17, { width: width - 16 });
      doc.font("Helvetica").fontSize(9).text(
        `${custAddress1}${custAddress2 ? ", " + custAddress2 : ""}\n${custCity}, ${custState} - ${custPincode}\nPhone: ${custPhone}`,
        left + 8,
        currentY + 32,
        { width: width - 16 }
      );
      currentY += 92;

      doc.lineWidth(1).moveTo(left, currentY).lineTo(right, currentY).stroke();

      // Payment / Order Details
      doc.font("Helvetica-Bold").fontSize(9).text(`Order #: ${orderNumber}`, left + 8, currentY + 8);
      doc.font("Helvetica-Bold").fontSize(10).text(
        isCod ? `COD Collect: Rs.${codCollectible}` : `Prepaid Value: Rs.${Number(order.totalEstimate || 0)}`,
        left + 8,
        currentY + 22
      );
      currentY += 42;

      doc.lineWidth(1).moveTo(left, currentY).lineTo(right, currentY).stroke();

      // Shipper / Return Address
      doc.font("Helvetica-Bold").fontSize(8).text("SHIPPED BY / RETURN TO:", left + 8, currentY + 6);
      doc.font("Helvetica").fontSize(8.5).text(
        `${sellerName}\n${sellerAddress}, ${sellerCity} - ${sellerPincode}\nPh: ${sellerPhone}`,
        left + 8,
        currentY + 18,
        { width: width - 16 }
      );

      // Footer
      doc.font("Helvetica").fontSize(7.5).fillColor("#475569").text(
        "Powered by SmartOdisha Logistics",
        left,
        top + height - 16,
        { width, align: "center" }
      );

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

export default { generateShadowfaxPdfLabel };
