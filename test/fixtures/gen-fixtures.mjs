// Regenerates the fixture .eml files next to this script. Run: node gen-fixtures.mjs
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const build = (opts) =>
  new Promise((resolve, reject) =>
    new MailComposer(opts).compile().build((err, msg) => (err ? reject(err) : resolve(msg))),
  );

// 1. plain text
writeFileSync(
  "plain.eml",
  await build({
    from: "Alice Example <alice@example.com>",
    to: "bob@example.com",
    subject: "Plain text hello",
    text: "Hello Bob,\n\nThis is a plain-text dev fixture.\n",
    headers: { "Message-ID": "<fixture-plain@example.com>" },
  }),
);

// 2. ~5 MiB PDF attachment (valid header, zero-padded body; size is what matters for dev/e2e)
const pdf = Buffer.concat([
  Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"),
  Buffer.alloc(5 * 1024 * 1024 - 64, 0x37),
  Buffer.from("\n%%EOF\n"),
]);
writeFileSync(
  "pdf-5mb.eml",
  await build({
    from: "Alice Example <alice@example.com>",
    to: "bob@example.com",
    subject: "Statement with big PDF",
    text: "See attached statement.",
    attachments: [{ filename: "statement.pdf", content: pdf, contentType: "application/pdf" }],
    headers: { "Message-ID": "<fixture-pdf@example.com>" },
  }),
);
console.log("pdf bytes:", pdf.length, "sha256:", createHash("sha256").update(pdf).digest("hex"));

// 3. inline (cid-referenced) image
const png1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
writeFileSync(
  "inline-image.eml",
  await build({
    from: "Alice Example <alice@example.com>",
    to: "bob@example.com",
    subject: "Inline image newsletter",
    html: '<html><body><p>Logo:</p><img src="cid:logo1"></body></html>',
    text: "Logo: see html version",
    attachments: [{ filename: "logo.png", content: png1x1, contentType: "image/png", cid: "logo1" }],
    headers: { "Message-ID": "<fixture-inline@example.com>" },
  }),
);
console.log("fixtures written");
