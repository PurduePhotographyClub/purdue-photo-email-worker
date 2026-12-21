import assert from "node:assert/strict";
import test from "node:test";
import emailWorker, {
  buildReceiptPayloads,
  extractTooCoolCustomerEmail,
  parseTooCoolReceiptText,
  processReceiptPayload,
  processReceiptPayloadBatch,
  processReceiptPayloadGroups,
  retryQueuedReceiptPayloads,
} from "./index.ts";

function createReceipt(lineItems) {
  return {
    customerId: "jdoe42",
    customerName: "Jane Doe",
    lineItems,
    orderId: "12345",
    purchasedAt: "2026-01-01T00:00:00.000Z",
  };
}

function createReceiptText(lineItem) {
  return [
    "Order: 12345",
    "Customer ID: jdoe42",
    "Jane Doe Order Date: 1 Jan 2026",
    "Quantity Description Price Discount Tax Total",
    lineItem,
    "PAID",
  ].join("\n");
}

function createForwardedTooCoolPdfLines() {
  return [
    "Order",
    "Page 1 of 1",
    "Order:",
    "Order Date:",
    "Customer ID:",
    "Ship To:",
    "Quantity Description Color Size Unit Price Shipping Sales Tax Price",
    "Thank you for using TooCOOL. Generated 8/25/2026 6:49:39 PM",
    "Items",
    "Shipping",
    "Sales Tax",
    "Total",
    "155859",
    "25 Aug 2026",
    "sampleid",
    "Sample Purchaser",
    "Sample Purchaser",
    "100 Example Ave.",
    "West Lafayette, IN 47907",
    "United States Of America",
    "1 Membership Dues F26 10.00 0.00 0.00 10.00",
    "(01760) PHOTOGRAPHY CLUB",
    "1 Facilities Access F26 20.00 0.00 0.00 20.00",
    "(01760) PHOTOGRAPHY CLUB",
    "PAID 30.00",
    "0.00",
    "0.00",
    "30.00",
  ];
}

function createStackedReceiptText(quantity, description, moneyValues) {
  return [
    "Order: 12345",
    "Customer ID: jdoe42",
    "Jane Doe Order Date: 1 Jan 2026",
    String(quantity),
    description,
    ...moneyValues,
    "PAID",
  ].join("\n");
}

function createPayload(overrides = {}) {
  return {
    amount: "$20.00",
    customerEmail: "jdoe42@purdue.edu",
    customerName: "Jane Doe",
    idempotencyKey: "toocool:12345:rolls:film:2000",
    kind: "rolls",
    orderId: "12345",
    productName: "Film rolls",
    purchasedAt: "2026-01-01T00:00:00.000Z",
    sourceSender: "trusted.sender@example.com",
    ...overrides,
  };
}

function createTooCoolEmailBody({
  customerEmail = "jdoe42@purdue.edu",
  orderId = "12345",
} = {}) {
  return [
    "ATTENTION: TooCOOL Order Confirmation",
    "Customer: Doe, Jane",
    "Order Date: 1/1/2026",
    "Shipping Name: Jane Doe",
    `Order Number: ${orderId}`,
    `Email: ${customerEmail}`,
  ].join("\n");
}

function createTestEnv(fetchImpl, { handleConfig = true } = {}) {
  const stored = new Map();
  const putOptions = new Map();
  return {
    env: {
      API_WORKER: {
        async fetch(input) {
          const request = input instanceof Request ? input : new Request(input);
          if (
            handleConfig &&
            request.method === "GET" &&
            new URL(request.url).pathname === "/internal/receipts/config"
          ) {
            return Response.json({
              settings: {
                allowedSenderEmail: "trusted.sender@example.com",
                receiptToAddress: "purchases@purduephotoclub.org",
              },
            });
          }
          return await fetchImpl(input);
        },
      },
      EMAIL_WORKER_INTERNAL_TOKEN: "test-token",
      RECEIPT_DEDUPE: {
        async delete(key) {
          stored.delete(key);
          putOptions.delete(key);
        },
        async get(key) {
          return stored.get(key) ?? null;
        },
        async list({ prefix }) {
          return {
            keys: Array.from(stored.keys())
              .filter((name) => name.startsWith(prefix))
              .map((name) => ({ name })),
            list_complete: true,
          };
        },
        async put(key, value, options) {
          stored.set(key, value);
          putOptions.set(key, options);
        },
      },
    },
    putOptions,
    stored,
  };
}

function createPdfWithText(lines) {
  const escapePdfText = (value) => value.replace(/([\\()])/g, "\\$1");
  const stream = [
    "BT /F1 12 Tf 72 720 Td",
    ...lines.map((line, index) =>
      `${index === 0 ? "" : "0 -18 Td "}(${escapePdfText(line)}) Tj`),
    "ET",
  ].join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];

  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  pdf += [
    "trailer",
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    "startxref",
    String(xrefOffset),
    "%%EOF",
  ].join("\n");

  return Buffer.from(pdf);
}

function createReceiptMimeEmail({
  body = createTooCoolEmailBody(),
  bodyContentType = "text/plain",
  fromHeader = "Trusted Sender <trusted.sender@example.com>",
  pdfCopies = 1,
  pdfLines = [
    "Order: 12345",
    "Customer ID: jdoe42",
    "Jane Doe Order Date: 1 Jan 2026",
    "Quantity Description Price Discount Tax Total",
    "1 Membership 20.00 20.00 0.00 20.00",
    "PAID",
  ],
} = {}) {
  const pdf = createPdfWithText(pdfLines);
  const boundary = "receipt-test-boundary";
  const fromHeaders = Array.isArray(fromHeader)
    ? fromHeader.map((value) => `From: ${value}`)
    : [`From: ${fromHeader}`];
  return Buffer.from([
    ...fromHeaders,
    "To: purchases@purduephotoclub.org",
    "Message-ID: <receipt-123@example.com>",
    "Subject: Purchase receipt",
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    `Content-Type: ${bodyContentType}; charset=utf-8`,
    "",
    body,
    ...Array.from({ length: pdfCopies }, (_, index) => [
      `--${boundary}`,
      `Content-Type: application/pdf; name="receipt-${index + 1}.pdf"`,
      `Content-Disposition: attachment; filename="receipt-${index + 1}.pdf"`,
      "Content-Transfer-Encoding: base64",
      "",
      pdf.toString("base64"),
    ]).flat(),
    `--${boundary}--`,
    "",
  ].join("\r\n"));
}

function createEmailMessage({
  authenticationResults,
  from = "trusted.sender@example.com",
  messageId = "<receipt-123@example.com>",
  raw = createReceiptMimeEmail(),
  rawSize = raw.byteLength,
  to = "purchases@purduephotoclub.org",
} = {}) {
  const rejections = [];
  const rawBytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const senderDomain = from.trim().toLowerCase().split("@")[1] || "example.com";
  const resolvedAuthResults = authenticationResults === undefined
    ? `mx.cloudflare.net; spf=pass smtp.mailfrom=${senderDomain}; dkim=pass header.d=${senderDomain}; dmarc=pass header.from=${senderDomain}`
    : authenticationResults;
  const headers = new Headers({ "message-id": messageId });
  if (resolvedAuthResults) {
    headers.set("authentication-results", resolvedAuthResults);
  }
  return {
    message: {
      from,
      headers,
      raw: new ReadableStream({
        start(controller) {
          controller.enqueue(rawBytes);
          controller.close();
        },
      }),
      rawSize,
      setReject(reason) {
        rejections.push(reason);
      },
      to,
    },
    rejections,
  };
}

function createIngressEnv(fetchImpl, overrides = {}) {
  const { env, putOptions, stored } = createTestEnv(fetchImpl, {
    handleConfig: false,
  });
  return {
    env: {
      ...env,
      RECEIPT_TO_ADDRESS: "purchases@purduephotoclub.org",
      ...overrides,
    },
    putOptions,
    stored,
  };
}

async function runEmailHandler(message, env) {
  await emailWorker.email(message, env, {
    passThroughOnException() {},
    waitUntil() {},
  });
}

test("does not build fulfillment payloads for non-positive totals or quantities", () => {
  const payloads = buildReceiptPayloads(
    createReceipt([
      {
        amount: "$20.00",
        description: "Membership",
        kind: "membership",
        quantity: 0,
        tier: "member",
        totalCents: 2_000,
        unitAmount: "$20.00",
        unitPriceCents: 2_000,
      },
      {
        amount: "$-20.00",
        description: "Membership refund",
        kind: "membership",
        quantity: 1,
        tier: "member",
        totalCents: -2_000,
        unitAmount: "$-20.00",
        unitPriceCents: -2_000,
      },
      {
        amount: "$0.00",
        description: "Membership",
        kind: "membership",
        quantity: 1,
        tier: "member",
        totalCents: 0,
        unitAmount: "$0.00",
        unitPriceCents: 0,
      },
      {
        amount: "$20.00",
        description: "Membership",
        kind: "membership",
        quantity: 1,
        tier: "member",
        totalCents: 2_000,
        unitAmount: "$20.00",
        unitPriceCents: 2_000,
      },
    ]),
    "jdoe42@purdue.edu",
  );

  assert.deepEqual(payloads, [
    {
      amount: "$20.00",
      customerEmail: "jdoe42@purdue.edu",
      customerName: "Jane Doe",
      idempotencyKey: "toocool:12345:membership:membership:2000",
      kind: "membership",
      orderId: "12345",
      productName: "Membership",
      purchasedAt: "2026-01-01T00:00:00.000Z",
      tier: "member",
    },
  ]);
});

test("preserves the legacy first key while distinguishing repeated lines and membership units", () => {
  const payloads = buildReceiptPayloads(
    createReceipt([
      {
        amount: "$40.00",
        description: "Membership",
        kind: "membership",
        quantity: 2,
        tier: "member",
        totalCents: 4_000,
        unitAmount: "$20.00",
        unitPriceCents: 2_000,
      },
      {
        amount: "$20.00",
        description: "Membership",
        kind: "membership",
        quantity: 1,
        tier: "member",
        totalCents: 4_000,
        unitAmount: "$40.00",
        unitPriceCents: 4_000,
      },
    ]),
    "jdoe42@purdue.edu",
  );

  assert.deepEqual(
    payloads.map((payload) => payload.idempotencyKey),
    [
      "toocool:12345:membership:membership:4000",
      "toocool:12345:membership:membership:4000:unit:2",
      "toocool:12345:membership:membership:4000:line:2",
    ],
  );
});

test("distinguishes calendar dates from order timestamps with an explicit offset", () => {
  const dateText = createReceiptText("1 Membership 10.00 0.00 0.00 10.00");
  const expected = [
    ["1 Jan 2026", "2026-01-01T00:00:00.000Z", "club_date"],
    ["1/1/2026", "2026-01-01T00:00:00.000Z", "club_date"],
    ["2026-01-01", "2026-01-01T00:00:00.000Z", "club_date"],
    ["2026-01-01T23:45:00", "2026-01-01T23:45:00.000Z", "club_date"],
    ["2026-01-01T23:45:00-05:00", "2026-01-02T04:45:00.000Z", "instant"],
  ];

  for (const [input, purchasedAt, purchaseTimePrecision] of expected) {
    const receipt = parseTooCoolReceiptText(dateText.replace("1 Jan 2026", input));
    assert.equal(receipt.purchasedAt, purchasedAt);
    assert.equal(receipt.purchaseTimePrecision, purchaseTimePrecision);
    const [payload] = buildReceiptPayloads(receipt, "jdoe42@purdue.edu");
    assert.equal(payload.purchasedAt, purchasedAt);
    assert.equal(payload.purchaseTimePrecision, purchaseTimePrecision);
    assert.equal(payload.idempotencyKey, "toocool:12345:membership:membership:1000");
  }
});

test("marks a PDF generation date when no order date can be recovered", () => {
  const text = createReceiptText("1 Membership 10.00 0.00 0.00 10.00")
    .replace("Jane Doe Order Date: 1 Jan 2026", "Jane Doe")
    .concat("\nThank you for using TooCOOL. Generated 1/3/2026 6:49:39 PM");
  const receipt = parseTooCoolReceiptText(text);
  const [payload] = buildReceiptPayloads(receipt, "jdoe42@purdue.edu");
  assert.equal(payload.purchasedAt, "2026-01-03T00:00:00.000Z");
  assert.equal(payload.purchaseTimePrecision, "document_date");
});

test("preserves date precision through receipt queue retries and legacy deduplication", async () => {
  const sent = [];
  const { env, stored } = createTestEnv(async (request) => {
    sent.push(await request.json());
    return sent.length === 1
      ? Response.json({ error: "unavailable" }, { status: 503 })
      : Response.json({ success: true }, { status: 202 });
  });
  const legacyPayload = createPayload();
  const payload = { ...legacyPayload, purchaseTimePrecision: "club_date" };

  await processReceiptPayload(env, payload, "2026-01-10T12:00:00.000Z");
  const queueKey = `receipt-retry:${payload.idempotencyKey}`;
  const queued = JSON.parse(stored.get(queueKey));
  assert.equal(queued.payload.purchaseTimePrecision, "club_date");
  await processReceiptPayload(env, legacyPayload, "2026-01-10T12:00:00.001Z");
  assert.equal(JSON.parse(stored.get(queueKey)).payload.purchaseTimePrecision, "club_date");
  await retryQueuedReceiptPayloads(env, new Date(Date.parse(queued.nextAttemptAt) + 1).toISOString());

  assert.deepEqual(sent, [payload, payload]);
  assert.deepEqual(await processReceiptPayload(env, legacyPayload), { duplicate: true, status: 200 });
  assert.equal(sent.length, 2);
});

test("multi-quantity basic memberships use unit pricing and member-tier keys", () => {
  const payloads = buildReceiptPayloads(
    parseTooCoolReceiptText(
      createReceiptText("3 Membership 10.00 30.00 0.00 30.00"),
    ),
    "jdoe42@purdue.edu",
  );

  assert.equal(payloads.length, 3);
  assert.deepEqual(payloads.map((payload) => payload.tier), [
    "member",
    "member",
    "member",
  ]);
  assert.deepEqual(payloads.map((payload) => payload.amount), [
    "$10.00",
    "$10.00",
    "$10.00",
  ]);
});

test("classifies print and film purchases while ignoring unsupported lines", () => {
  const payloads = buildReceiptPayloads(
    parseTooCoolReceiptText([
      "Order: 12345",
      "Customer ID: jdoe42",
      "Jane Doe Order Date: 1 Jan 2026",
      "Quantity Description Price Discount Tax Total",
      "1 Printing Credit 5.00 0.00 0.00 5.00",
      "1 Film Processing 8.00 0.00 0.00 8.00",
      "1 Club Donation 2.00 0.00 0.00 2.00",
      "PAID",
    ].join("\n")),
    "jdoe42@purdue.edu",
  );

  assert.deepEqual(
    payloads.map(({ amount, kind, productName }) => ({
      amount,
      kind,
      productName,
    })),
    [
      {
        amount: "$5.00",
        kind: "prints",
        productName: "Printing Credit",
      },
      {
        amount: "$8.00",
        kind: "rolls",
        productName: "Film Processing",
      },
    ],
  );
});

test("parses TooCOOL column-ordered text when footer copy precedes the item row", () => {
  const payloads = buildReceiptPayloads(
    parseTooCoolReceiptText([
      "Order",
      "Page 1 of 1",
      "Order:",
      "Order Date:",
      "Customer ID:",
      "Ship To:",
      "Quantity Description Color Size Unit Price Shipping Sales Tax Price",
      "Thank you for using TooCOOL. Generated 1/17/2026 10:56:34 AM",
      "Items",
      "Shipping",
      "Sales Tax",
      "Total",
      "143954",
      "17 Jan 2026",
      "griff329",
      "Alejandro Steven",
      "Alejandro Steven Griffith",
      "7337 Fredericks Dr E",
      "Indianapolis, IN 46260",
      "United States Of America",
      "1 Membership Dues S26 10.00 0.00 0.00 10.00",
      "(01760) PHOTOGRAPHY CLUB",
      "PAID 10.00",
      "0.00",
      "0.00",
      "10.00",
    ].join("\n")),
    "griff329@purdue.edu",
  );

  assert.deepEqual(payloads, [{
    amount: "$10.00",
    customerEmail: "griff329@purdue.edu",
    customerName: "Alejandro Steven Griffith",
    idempotencyKey:
      "toocool:143954:membership:membership-dues-s26:1000",
    kind: "membership",
    orderId: "143954",
    productName: "Membership Dues S26",
    purchasedAt: "2026-01-17T00:00:00.000Z",
    purchaseTimePrecision: "club_date",
    tier: "member",
  }]);
});

test("parses a letter-only Purdue alias and separate membership and facilities lines", () => {
  const payloads = buildReceiptPayloads(
    parseTooCoolReceiptText(createForwardedTooCoolPdfLines().join("\n")),
    "sampleid@purdue.edu",
  );

  assert.deepEqual(
    payloads.map(({ amount, customerEmail, kind, productName, tier }) => ({
      amount,
      customerEmail,
      kind,
      productName,
      tier,
    })),
    [
      {
        amount: "$10.00",
        customerEmail: "sampleid@purdue.edu",
        kind: "membership",
        productName: "Membership Dues F26",
        tier: "member",
      },
      {
        amount: "$20.00",
        customerEmail: "sampleid@purdue.edu",
        kind: "membership",
        productName: "Facilities Access F26",
        tier: "facilities",
      },
    ],
  );
});

test("normalizes username and Purdue email customer IDs", () => {
  for (const printedCustomerId of [
    "sampleid",
    "sampleid@purdue.edu",
    "sampleid@purdu",
  ]) {
    const lines = createForwardedTooCoolPdfLines().map((line) =>
      line === "sampleid" ? printedCustomerId : line
    );
    const receipt = parseTooCoolReceiptText(lines.join("\n"));
    const payloads = buildReceiptPayloads(
      receipt,
      "actual.recipient@example.com",
    );

    assert.equal(receipt.customerId, "sampleid");
    assert.equal(receipt.customerName, "Sample Purchaser");
    assert.deepEqual(
      payloads.map(({ customerEmail }) => customerEmail),
      ["actual.recipient@example.com", "actual.recipient@example.com"],
    );
  }

  for (const invalidCustomerId of [
    "sampleid@example.com",
    "sampleid@purdue",
    "sampleid@purdu.edu",
    "sampleid@purdue.edu@example.com",
  ]) {
    const invalidCustomerIdLines = createForwardedTooCoolPdfLines().map((line) =>
      line === "sampleid" ? invalidCustomerId : line
    );
    assert.throws(
      () => parseTooCoolReceiptText(invalidCustomerIdLines.join("\n")),
      /Missing TooCOOL customer id/,
    );
  }
});

test("extracts the labeled customer email from the BOSO message body", () => {
  const forwardedText = [
    "From: BOSOFinance@Purdue.edu",
    "To: sahin3@purdue.edu; croteaud@purdue.edu",
    "Subject: TooCOOL Order Confirmation",
    "ATTENTION: TooCOOL Order Confirmation",
    "Customer: Werling, Payton Porter",
    "Order Date: 8/28/2026",
    "Shipping Name: Payton Werling",
    "Order Number: 156565",
    "Email: werlingp@purdue.edu",
  ].join("\n");
  const forwardedHtml = [
    '<p>To: <a href="mailto:sahin3@purdue.edu">sahin3@purdue.edu</a>; ',
    '<a href="mailto:croteaud@purdue.edu">croteaud@purdue.edu</a></p>',
    "<p>ATTENTION: TooCOOL Order Confirmation</p>",
    "<table>",
    "<tr><th>Customer:</th><td>Werling, Payton Porter</td><th>Order Date:</th><td>8/28/2026</td></tr>",
    "<tr><th>Shipping Name:</th><td>Payton Werling</td><th>Order Number:</th><td>156565</td></tr>",
    "<tr><th>Email:</th>",
    '<td><a href="mailto:werlingp@purdue.edu">WERLINGP@purdue.edu</a></td></tr>',
    "</table>",
  ].join("");

  assert.equal(
    extractTooCoolCustomerEmail({ text: forwardedText }, "156565"),
    "werlingp@purdue.edu",
  );
  assert.equal(
    extractTooCoolCustomerEmail({ html: forwardedHtml }, "156565"),
    "werlingp@purdue.edu",
  );
});

test("accepts non-Purdue customer emails and rejects unsafe ambiguity", () => {
  assert.equal(
    extractTooCoolCustomerEmail({
      text: createTooCoolEmailBody({ customerEmail: "customer@example.com" }),
    }, "12345"),
    "customer@example.com",
  );
  assert.throws(
    () => extractTooCoolCustomerEmail({ text: "Receipt attached." }),
    /Missing TooCOOL customer email/,
  );
  assert.throws(
    () => extractTooCoolCustomerEmail({
      text: createTooCoolEmailBody({ customerEmail: "not-an-email" }),
    }),
    /valid email address/,
  );
  assert.throws(
    () => extractTooCoolCustomerEmail({
      html: `<p>${createTooCoolEmailBody({
        customerEmail: "second@purdue.edu",
      })}</p>`,
      text: createTooCoolEmailBody({ customerEmail: "first@purdue.edu" }),
    }),
    /multiple customer emails/,
  );
  assert.throws(
    () => extractTooCoolCustomerEmail({
      text: createTooCoolEmailBody({ customerEmail: "buyer@example.com" }),
    }, "99999"),
    /matching TooCOOL order/,
  );
});

test("does not use signature fields or content inside malformed html", () => {
  const bodyWithoutCustomerEmail = [
    "ATTENTION: TooCOOL Order Confirmation",
    "Customer: Doe, Jane",
    "Order Date: 1/1/2026",
    "Shipping Name: Jane Doe",
    "Order Number: 12345",
    "Thank you for your order.",
    "Treasurer signature",
    "Email: treasurer@example.com",
  ].join("\n");

  assert.throws(
    () => extractTooCoolCustomerEmail({ text: bodyWithoutCustomerEmail }, "12345"),
    /Missing TooCOOL customer email/,
  );
  assert.throws(
    () => extractTooCoolCustomerEmail({
      html: `<script>${createTooCoolEmailBody({
        customerEmail: "attacker@example.com",
      })}`,
    }, "12345"),
    /Missing TooCOOL customer email/,
  );
});

test("does not mistake a purchaser name for a missing column-ordered customer id", () => {
  const lines = createForwardedTooCoolPdfLines();
  const customerIdIndex = lines.indexOf("sampleid");
  const withoutCustomerId = [
    ...lines.slice(0, customerIdIndex),
    ...lines.slice(customerIdIndex + 1),
  ];

  assert.throws(
    () => parseTooCoolReceiptText(withoutCustomerId.join("\n")),
    /Missing TooCOOL customer id/,
  );
});

test("rejects parsed receipt lines with an invalid quantity or total before classification", () => {
  assert.throws(
    () => parseTooCoolReceiptText(
      createReceiptText("0 Membership 20.00 20.00 0.00 20.00"),
    ),
    /does not contain any supported line items/,
  );
  assert.throws(
    () => parseTooCoolReceiptText(
      createReceiptText("1 Membership Refund -20.00 -20.00 0.00 -20.00"),
    ),
    /does not contain any supported line items/,
  );
  assert.throws(
    () => parseTooCoolReceiptText(
      createReceiptText("1 Membership -10.00 10.00 0.00 10.00"),
    ),
    /does not contain any supported line items/,
  );
});

test("rejects invalid stacked receipt lines before classification", () => {
  assert.throws(
    () => parseTooCoolReceiptText(
      createStackedReceiptText(0, "Membership", [
        "20.00",
        "20.00",
        "0.00",
        "20.00",
      ]),
    ),
    /does not contain any supported line items/,
  );
  assert.throws(
    () => parseTooCoolReceiptText(
      createStackedReceiptText(1, "Membership", [
        "-10.00",
        "10.00",
        "0.00",
        "10.00",
      ]),
    ),
    /does not contain any supported line items/,
  );
});

test("bounds supported receipt lines and total fulfillment payloads", () => {
  const printItem = {
    amount: "$1.00",
    description: "Print order",
    kind: "prints",
    quantity: 1,
    tier: null,
    totalCents: 100,
    unitAmount: "$1.00",
    unitPriceCents: 100,
  };
  assert.throws(
    () => buildReceiptPayloads(
      createReceipt(
        Array.from({ length: 51 }, (_, index) => ({
          ...printItem,
          description: `Print order ${index + 1}`,
        })),
      ),
      "jdoe42@purdue.edu",
    ),
    /too many supported line items/,
  );

  const membershipItem = {
    amount: "$200.00",
    description: "Membership",
    kind: "membership",
    quantity: 20,
    tier: "member",
    totalCents: 20_000,
    unitAmount: "$10.00",
    unitPriceCents: 1_000,
  };
  assert.throws(
    () => buildReceiptPayloads(
      createReceipt([
        membershipItem,
        { ...membershipItem, description: "Membership dues" },
        { ...membershipItem, description: "Basic membership" },
      ]),
      "jdoe42@purdue.edu",
    ),
    /too many fulfillment items/,
  );
});

test("queues a receipt after transport failure and retries it durably", async () => {
  const stored = new Map();
  let apiCalls = 0;
  const env = {
    API_WORKER: {
      async fetch(input) {
        const request = input instanceof Request ? input : new Request(input);
        if (
          request.method === "GET" &&
          new URL(request.url).pathname === "/internal/receipts/config"
        ) {
          return Response.json({
            settings: {
              allowedSenderEmail: "trusted.sender@example.com",
              receiptToAddress: "purchases@purduephotoclub.org",
            },
          });
        }
        apiCalls += 1;
        if (apiCalls === 1) {
          throw new Error("transport unavailable");
        }
        return Response.json({ success: true });
      },
    },
    EMAIL_WORKER_INTERNAL_TOKEN: "test-token",
    RECEIPT_DEDUPE: {
      async delete(key) {
        stored.delete(key);
      },
      async get(key) {
        return stored.get(key) ?? null;
      },
      async list({ prefix }) {
        return {
          keys: Array.from(stored.keys())
            .filter((name) => name.startsWith(prefix))
            .map((name) => ({ name })),
          list_complete: true,
        };
      },
      async put(key, value) {
        stored.set(key, value);
      },
    },
  };
  const payload = {
    amount: "$20.00",
    customerEmail: "jdoe42@purdue.edu",
    customerName: "Jane Doe",
    idempotencyKey: "toocool:12345:rolls:film:2000",
    kind: "rolls",
    orderId: "12345",
    productName: "Film rolls",
    purchasedAt: "2026-01-01T00:00:00.000Z",
    sourceSender: "trusted.sender@example.com",
  };

  const queued = await processReceiptPayload(env, payload);
  const retryState = JSON.parse(
    stored.get(`receipt-retry:${payload.idempotencyKey}`),
  );
  assert.equal(retryState.recipientSource, "email-body-v1");
  const retry = await retryQueuedReceiptPayloads(
    env,
    new Date(Date.parse(retryState.nextAttemptAt) + 1).toISOString(),
  );

  assert.equal(apiCalls, 2);
  assert.deepEqual(queued, { duplicate: false, queued: true, status: 202 });
  assert.deepEqual(retry, { failed: 0, retried: 1, scanned: 1, succeeded: 1 });
  assert.equal(
    JSON.parse(stored.get(`receipt:${payload.idempotencyKey}`)).status,
    "fulfilled",
  );
  assert.equal(stored.has(`receipt-retry:${payload.idempotencyKey}`), false);
});

test("a fresh processing lease remains queued instead of being acknowledged as fulfilled", async () => {
  const stored = new Map();
  let apiCalls = 0;
  const env = {
    API_WORKER: {
      async fetch() {
        apiCalls += 1;
        return Response.json({ success: true });
      },
    },
    EMAIL_WORKER_INTERNAL_TOKEN: "test-token",
    RECEIPT_DEDUPE: {
      async delete(key) {
        stored.delete(key);
      },
      async get(key) {
        return stored.get(key) ?? null;
      },
      async list() {
        return { keys: [], list_complete: true };
      },
      async put(key, value) {
        stored.set(key, value);
      },
    },
  };
  const payload = {
    amount: "$20.00",
    customerEmail: "jdoe42@purdue.edu",
    customerName: "Jane Doe",
    idempotencyKey: "toocool:12345:rolls:film:2000",
    kind: "rolls",
    orderId: "12345",
    productName: "Film rolls",
    purchasedAt: "2026-01-01T00:00:00.000Z",
  };
  stored.set(
    `receipt-retry:${payload.idempotencyKey}`,
    JSON.stringify({
      attempts: 0,
      payload,
      processingStartedAt: new Date().toISOString(),
      recipientSource: "email-body-v1",
      status: "processing",
    }),
  );

  const result = await processReceiptPayload(env, payload);

  assert.deepEqual(result, { duplicate: false, queued: true, status: 202 });
  assert.equal(apiCalls, 0);
});

test("scheduled retries dead-letter payloads created before body recipients", async () => {
  let apiCalls = 0;
  const { env, stored } = createTestEnv(async () => {
    apiCalls += 1;
    return Response.json({ success: true });
  });
  const legacyPayload = createPayload({
    customerEmail: "aportiere@purdue.edu",
    idempotencyKey: "toocool:156565:membership:membership-dues-f26:1000",
    orderId: "156565",
  });
  const retryKey = `receipt-retry:${legacyPayload.idempotencyKey}`;
  stored.set(retryKey, JSON.stringify({
    attempts: 1,
    nextAttemptAt: "2026-09-03T12:00:00.000Z",
    payload: legacyPayload,
    status: "retry",
  }));

  const result = await retryQueuedReceiptPayloads(
    env,
    "2026-09-03T12:00:00.001Z",
  );

  assert.equal(apiCalls, 0);
  assert.deepEqual(result, {
    failed: 1,
    retried: 0,
    scanned: 1,
    succeeded: 0,
  });
  assert.equal(stored.has(retryKey), false);
  const failed = JSON.parse(stored.get(
    `receipt-failed:${legacyPayload.idempotencyKey}`,
  ));
  assert.match(failed.error, /body recipient selection/);
});

test("permanent API failures move to a dead-letter prefix outside the retry scan", async () => {
  for (const status of [400, 409, 422]) {
    const { env, stored } = createTestEnv(async () =>
      Response.json({ error: "permanent" }, { status }));
    const payload = createPayload({
      idempotencyKey: `toocool:12345:rolls:film:${status}`,
    });

    await assert.rejects(processReceiptPayload(env, payload), new RegExp(`HTTP ${status}`));

    const failedKey = `receipt-failed:${payload.idempotencyKey}`;
    const deadLetter = JSON.parse(stored.get(failedKey));
    assert.equal(deadLetter.status, "failed");
    assert.deepEqual(deadLetter.payload, payload);
    assert.equal(stored.has(`receipt-retry:${payload.idempotencyKey}`), false);

    const retry = await retryQueuedReceiptPayloads(env);
    assert.deepEqual(retry, { failed: 0, retried: 0, scanned: 0, succeeded: 0 });
  }
});

test("auth and route failures enter the bounded retry queue with exponential backoff", async () => {
  for (const status of [401, 403, 404]) {
    const { env, stored } = createTestEnv(async () =>
      Response.json({ error: "operational" }, { status }));
    const payload = createPayload({
      idempotencyKey: `toocool:12345:rolls:film:${status}`,
    });
    const firstAttemptAt = "2026-07-24T12:00:00.000Z";

    assert.deepEqual(
      await processReceiptPayload(env, payload, firstAttemptAt),
      { duplicate: false, queued: true, status: 202 },
    );
    const firstRetry = JSON.parse(
      stored.get(`receipt-retry:${payload.idempotencyKey}`),
    );
    assert.equal(firstRetry.attempts, 1);
    assert.equal(firstRetry.nextAttemptAt, "2026-07-24T12:05:00.000Z");
    assert.equal(stored.has(`receipt-failed:${payload.idempotencyKey}`), false);

    await retryQueuedReceiptPayloads(env, "2026-07-24T12:05:00.001Z");
    const secondRetry = JSON.parse(
      stored.get(`receipt-retry:${payload.idempotencyKey}`),
    );
    assert.equal(secondRetry.attempts, 2);
    assert.equal(secondRetry.nextAttemptAt, "2026-07-24T12:15:00.001Z");
    assert.equal(stored.has(`receipt-failed:${payload.idempotencyKey}`), false);
  }
});

test("retryable API failures dead-letter after five total attempts", async () => {
  let apiCalls = 0;
  const { env, stored } = createTestEnv(async () => {
    apiCalls += 1;
    return Response.json({ error: "authorization unavailable" }, { status: 401 });
  });
  const payload = createPayload({
    idempotencyKey: "toocool:12345:rolls:film:bounded-auth-retry",
  });

  assert.deepEqual(
    await processReceiptPayload(env, payload, "2026-07-24T12:00:00.000Z"),
    { duplicate: false, queued: true, status: 202 },
  );

  let finalRetryResult = null;
  while (stored.has(`receipt-retry:${payload.idempotencyKey}`)) {
    const retryState = JSON.parse(
      stored.get(`receipt-retry:${payload.idempotencyKey}`),
    );
    finalRetryResult = await retryQueuedReceiptPayloads(
      env,
      new Date(Date.parse(retryState.nextAttemptAt) + 1).toISOString(),
    );
  }

  const deadLetter = JSON.parse(
    stored.get(`receipt-failed:${payload.idempotencyKey}`),
  );
  assert.equal(apiCalls, 5);
  assert.equal(deadLetter.attempts, 5);
  assert.equal(deadLetter.status, "failed");
  assert.deepEqual(deadLetter.payload, payload);
  assert.equal(stored.has(`receipt-retry:${payload.idempotencyKey}`), false);
  assert.deepEqual(finalRetryResult, {
    failed: 1,
    retried: 1,
    scanned: 1,
    succeeded: 0,
  });
});

test("scheduled retries load sender policy once and dead-letter revoked or missing senders", async () => {
  const calls = [];
  const { env, stored } = createTestEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    calls.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({ success: true });
  }, {
    handleConfig: false,
  });
  env.API_WORKER = {
    async fetch(input) {
      const request = input instanceof Request ? input : new Request(input);
      calls.push(`${request.method} ${new URL(request.url).pathname}`);
      if (
        request.method === "GET" &&
        new URL(request.url).pathname === "/internal/receipts/config"
      ) {
        return Response.json({
          settings: {
            allowedSenderEmail: "trusted.sender@example.com",
            receiptToAddress: "purchases@purduephotoclub.org",
          },
        });
      }
      return Response.json({ success: true });
    },
  };

  const payloads = [
    createPayload({ idempotencyKey: "receipt-authorized" }),
    createPayload({
      idempotencyKey: "receipt-revoked",
      sourceSender: "former.sender@example.com",
    }),
    createPayload({
      idempotencyKey: "receipt-missing-sender",
      sourceSender: undefined,
    }),
  ];
  for (const payload of payloads) {
    stored.set(`receipt-retry:${payload.idempotencyKey}`, JSON.stringify({
      attempts: 1,
      nextAttemptAt: "2026-07-24T12:00:00.000Z",
      payload,
      recipientSource: "email-body-v1",
      status: "retry",
    }));
  }

  const result = await retryQueuedReceiptPayloads(
    env,
    "2026-07-24T12:00:00.001Z",
  );

  assert.deepEqual(result, {
    failed: 2,
    retried: 1,
    scanned: 3,
    succeeded: 1,
  });
  assert.deepEqual(calls, [
    "GET /internal/receipts/config",
    "POST /internal/receipts",
  ]);
  assert.equal(stored.has("receipt:receipt-authorized"), true);
  for (const idempotencyKey of ["receipt-revoked", "receipt-missing-sender"]) {
    assert.equal(stored.has(`receipt-retry:${idempotencyKey}`), false);
    const failed = JSON.parse(
      stored.get(`receipt-failed:${idempotencyKey}`),
    );
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /sender/i);
  }
});

test("an authorized redelivery refreshes queued sender metadata before the retry is due", async () => {
  let postCalls = 0;
  const { env, stored } = createTestEnv(async () => {
    postCalls += 1;
    return postCalls === 1
      ? Response.json({ error: "unavailable" }, { status: 503 })
      : Response.json({ success: true });
  });
  const originalPayload = createPayload({
    idempotencyKey: "sender-refresh",
    sourceMessageId: "<old-message@example.com>",
    sourceSender: "former.sender@example.com",
  });
  const refreshedPayload = {
    ...originalPayload,
    sourceMessageId: "<new-message@example.com>",
    sourceSender: "trusted.sender@example.com",
  };

  assert.deepEqual(
    await processReceiptPayload(
      env,
      originalPayload,
      "2026-07-24T12:00:00.000Z",
    ),
    { duplicate: false, queued: true, status: 202 },
  );
  assert.deepEqual(
    await processReceiptPayload(
      env,
      refreshedPayload,
      "2026-07-24T12:01:00.000Z",
    ),
    { duplicate: false, queued: true, status: 202 },
  );

  const retryKey = `receipt-retry:${originalPayload.idempotencyKey}`;
  const queued = JSON.parse(stored.get(retryKey));
  assert.equal(postCalls, 1);
  assert.equal(queued.payload.sourceSender, "trusted.sender@example.com");
  assert.equal(queued.payload.sourceMessageId, "<new-message@example.com>");

  assert.deepEqual(
    await retryQueuedReceiptPayloads(
      env,
      new Date(Date.parse(queued.nextAttemptAt) + 1).toISOString(),
    ),
    { failed: 0, retried: 1, scanned: 1, succeeded: 1 },
  );
  assert.equal(postCalls, 2);
  assert.equal(stored.has("receipt:sender-refresh"), true);
});

test("scheduled retries leave the queue untouched when sender policy cannot be resolved", async () => {
  let postCalls = 0;
  const { env, stored } = createTestEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    if (
      request.method === "GET" &&
      new URL(request.url).pathname === "/internal/receipts/config"
    ) {
      return Response.json({ error: "unavailable" }, { status: 503 });
    }
    postCalls += 1;
    return Response.json({ success: true });
  }, {
    handleConfig: false,
  });
  const payload = createPayload({ idempotencyKey: "policy-unavailable" });
  const retryKey = `receipt-retry:${payload.idempotencyKey}`;
  const retryRecord = {
    attempts: 1,
    nextAttemptAt: "2026-07-24T12:00:00.000Z",
    payload,
    recipientSource: "email-body-v1",
    status: "retry",
  };
  stored.set(retryKey, JSON.stringify(retryRecord));

  await assert.rejects(
    retryQueuedReceiptPayloads(env, "2026-07-24T12:00:00.001Z"),
    /HTTP 503/,
  );

  assert.equal(postCalls, 0);
  assert.deepEqual(JSON.parse(stored.get(retryKey)), retryRecord);
  assert.equal(
    stored.has(`receipt-failed:${payload.idempotencyKey}`),
    false,
  );
});

test("terminal dedupe fingerprints reject changed payloads and clean stale queue state", async () => {
  let apiCalls = 0;
  const { env, stored } = createTestEnv(async () => {
    apiCalls += 1;
    return Response.json({ success: true });
  });
  const payload = createPayload();
  const retryKey = `receipt-retry:${payload.idempotencyKey}`;
  const failedKey = `receipt-failed:${payload.idempotencyKey}`;

  await processReceiptPayload(env, payload);
  const terminal = JSON.parse(stored.get(`receipt:${payload.idempotencyKey}`));
  assert.match(terminal.payloadFingerprint, /^[a-f0-9]{64}$/);

  stored.set(retryKey, JSON.stringify({ attempts: 1, payload, status: "retry" }));
  stored.set(failedKey, JSON.stringify({ attempts: 1, payload, status: "failed" }));
  assert.deepEqual(await processReceiptPayload(env, payload), {
    duplicate: true,
    status: 200,
  });
  assert.equal(stored.has(retryKey), false);
  assert.equal(stored.has(failedKey), false);

  await assert.rejects(
    processReceiptPayload(env, { ...payload, customerName: "Changed Name" }),
    /conflicts with completed fulfillment state/,
  );
  assert.equal(apiCalls, 1);
  const conflict = JSON.parse(stored.get(failedKey));
  assert.equal(conflict.status, "failed");
  assert.equal(conflict.payload.customerName, "Changed Name");

  assert.deepEqual(await processReceiptPayload(env, payload), {
    duplicate: true,
    status: 200,
  });
  assert.deepEqual(JSON.parse(stored.get(failedKey)), conflict);
});

test("payload batches continue after a permanent line failure and aggregate errors", async () => {
  const attempted = [];
  const { env, stored } = createTestEnv(async (request) => {
    const payload = await request.json();
    attempted.push(payload.idempotencyKey);
    return payload.idempotencyKey.endsWith(":first")
      ? Response.json({ error: "conflict" }, { status: 409 })
      : Response.json({ success: true });
  });
  const payloads = [
    createPayload({ idempotencyKey: "toocool:12345:rolls:first" }),
    createPayload({ idempotencyKey: "toocool:12345:rolls:second" }),
    createPayload({ idempotencyKey: "toocool:12345:rolls:third" }),
  ];

  await assert.rejects(
    processReceiptPayloadBatch(env, payloads),
    (error) => error instanceof AggregateError && error.errors.length === 1,
  );

  assert.deepEqual(attempted, payloads.map((payload) => payload.idempotencyKey));
  assert.equal(stored.has("receipt-failed:toocool:12345:rolls:first"), true);
  assert.equal(stored.has("receipt:toocool:12345:rolls:second"), true);
  assert.equal(stored.has("receipt:toocool:12345:rolls:third"), true);
});

test("whole-email payload caps are checked before any attachment group dispatches", async () => {
  let apiCalls = 0;
  const { env } = createTestEnv(async () => {
    apiCalls += 1;
    return Response.json({ success: true });
  });
  const firstAttachment = Array.from({ length: 30 }, (_, index) =>
    createPayload({ idempotencyKey: `toocool:12345:rolls:first-${index}` }));
  const secondAttachment = Array.from({ length: 21 }, (_, index) =>
    createPayload({ idempotencyKey: `toocool:12345:rolls:second-${index}` }));

  await assert.rejects(
    processReceiptPayloadGroups(env, [firstAttachment, secondAttachment]),
    /too many fulfillment items across attachments/,
  );
  assert.equal(apiCalls, 0);
});

test("email ingress does not accept the legacy shared internal token", async () => {
  let apiCalls = 0;
  const { env } = createIngressEnv(async () => {
    apiCalls += 1;
    return Response.json({ success: true });
  });
  delete env.EMAIL_WORKER_INTERNAL_TOKEN;
  env.INTERNAL_TOKEN = "legacy-shared-token";
  const { message, rejections } = createEmailMessage();

  await runEmailHandler(message, env);

  assert.equal(apiCalls, 0);
  assert.deepEqual(rejections, ["Receipt processing failed."]);
});

test("email ingress loads the dashboard sender config and forwards source metadata", async () => {
  const calls = [];
  const { env, putOptions, stored } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    const pathname = new URL(request.url).pathname;
    const body = request.method === "POST"
      ? await request.clone().json()
      : null;
    calls.push({
      body,
      headers: Object.fromEntries(request.headers),
      method: request.method,
      pathname,
    });

    if (pathname === "/internal/receipts/config") {
      return Response.json({
        settings: {
          allowedSenderEmail: "trusted.sender@example.com",
          receiptToAddress: "purchases@purduephotoclub.org",
        },
      });
    }
    return Response.json({ success: true });
  });
  const { message, rejections } = createEmailMessage({
    from: "  TRUSTED.SENDER@EXAMPLE.COM ",
  });

  await runEmailHandler(message, env);

  assert.deepEqual(rejections, []);
  assert.deepEqual(
    calls.map(({ method, pathname }) => `${method} ${pathname}`),
    [
      "GET /internal/receipts/config",
      "POST /internal/receipts",
    ],
  );
  assert.equal(
    calls[0].headers["x-pcc-internal-source"],
    "email-worker",
  );
  assert.equal(calls[0].headers["x-internal-token"], "test-token");
  assert.equal(calls[1].headers["x-internal-token"], "test-token");
  assert.equal(
    calls[1].body.sourceSender,
    "trusted.sender@example.com",
  );
  assert.equal(
    calls[1].body.sourceMessageId,
    "<receipt-123@example.com>",
  );
  const cachedConfig = JSON.parse(stored.get("receipt-ingress-config:v1"));
  assert.deepEqual(
    {
      allowedSenderEmail: cachedConfig.allowedSenderEmail,
      receiptToAddress: cachedConfig.receiptToAddress,
    },
    {
      allowedSenderEmail: "trusted.sender@example.com",
      receiptToAddress: "purchases@purduephotoclub.org",
    },
  );
  assert.equal(typeof cachedConfig.cachedAt, "number");
  assert.deepEqual(Object.keys(cachedConfig).sort(), [
    "allowedSenderEmail",
    "cachedAt",
    "receiptToAddress",
  ]);
  assert.deepEqual(putOptions.get("receipt-ingress-config:v1"), {
    expirationTtl: 15 * 60,
  });
});

test("email ingress fulfills both items forwarded from BOSO by the configured treasurer", async () => {
  const calls = [];
  const { env } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    const pathname = new URL(request.url).pathname;
    calls.push({
      body: request.method === "POST" ? await request.clone().json() : null,
      method: request.method,
      pathname,
    });
    if (pathname === "/internal/receipts/config") {
      return Response.json({
        settings: {
          allowedSenderEmail: "treasurer@purdue.edu",
          receiptToAddress: "purchases@purduephotoclub.org",
        },
      });
    }
    return Response.json({ success: true });
  });
  const raw = createReceiptMimeEmail({
    body: [
      "Purdue University W. Lafayette",
      "ATTENTION: TooCOOL Order Confirmation",
      "Customer: Werling, Payton Porter",
      "Order Date: 8/25/2026",
      "Shipping Name: Payton Werling",
      "Order Number: 155859",
      "Email: werlingp@purdue.edu",
    ].join("\n"),
    fromHeader: "Club Treasurer <treasurer@purdue.edu>",
    pdfLines: createForwardedTooCoolPdfLines().map((line) =>
      line === "sampleid" ? "aPortiere" : line
    ),
  });
  const { message, rejections } = createEmailMessage({
    from: "treasurer@purdue.edu",
    raw,
  });

  await runEmailHandler(message, env);

  assert.deepEqual(rejections, []);
  assert.deepEqual(
    calls.map(({ method, pathname }) => `${method} ${pathname}`),
    [
      "GET /internal/receipts/config",
      "POST /internal/receipts",
      "POST /internal/receipts",
    ],
  );
  assert.deepEqual(
    calls.slice(1).map(({ body }) => ({
      amount: body.amount,
      customerEmail: body.customerEmail,
      productName: body.productName,
      sourceSender: body.sourceSender,
      tier: body.tier,
    })),
    [
      {
        amount: "$10.00",
        customerEmail: "werlingp@purdue.edu",
        productName: "Membership Dues F26",
        sourceSender: "treasurer@purdue.edu",
        tier: "member",
      },
      {
        amount: "$20.00",
        customerEmail: "werlingp@purdue.edu",
        productName: "Facilities Access F26",
        sourceSender: "treasurer@purdue.edu",
        tier: "facilities",
      },
    ],
  );
});

test("email ingress reads the labeled customer email from an html BOSO body", async () => {
  const requests = [];
  const { env } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    if (new URL(request.url).pathname === "/internal/receipts/config") {
      return Response.json({
        settings: {
          allowedSenderEmail: "treasurer@purdue.edu",
          receiptToAddress: "purchases@purduephotoclub.org",
        },
      });
    }
    requests.push(request);
    return Response.json({ success: true });
  });
  const raw = createReceiptMimeEmail({
    body: [
      "<p>Purdue University W. Lafayette</p>",
      "<p>ATTENTION: TooCOOL Order Confirmation</p>",
      '<p>To: <a href="mailto:sahin3@purdue.edu">sahin3@purdue.edu</a>; ',
      '<a href="mailto:croteaud@purdue.edu">croteaud@purdue.edu</a></p>',
      "<table>",
      "<tr><th>Customer:</th><td>Sample, Trent</td><th>Order Date:</th><td>8/25/2026</td></tr>",
      "<tr><th>Shipping Name:</th><td>Trent Sample</td><th>Order Number:</th><td>155859</td></tr>",
      '<tr><th>Email:</th><td><a href="mailto:samplet@gmail.com">samplet@gmail.com</a></td></tr>',
      "</table>",
    ].join(""),
    bodyContentType: "text/html",
    fromHeader: "Club Treasurer <treasurer@purdue.edu>",
    pdfLines: createForwardedTooCoolPdfLines().map((line) =>
      line === "sampleid" ? "aPortiere" : line
    ),
  });
  const { message, rejections } = createEmailMessage({
    from: "treasurer@purdue.edu",
    raw,
  });

  await runEmailHandler(message, env);

  assert.deepEqual(rejections, []);
  assert.equal(requests.length, 2);

  const bodies = await Promise.all(requests.map((request) => request.json()));
  assert.deepEqual(
    bodies.map((body) => body.customerEmail),
    ["samplet@gmail.com", "samplet@gmail.com"],
  );
});

test("email ingress never falls back to the PDF customer id", async () => {
  for (const body of [
    "Receipt attached.",
    createTooCoolEmailBody({ customerEmail: "not-an-email", orderId: "155859" }),
    [
      createTooCoolEmailBody({ customerEmail: "first@example.com", orderId: "155859" }),
      createTooCoolEmailBody({ customerEmail: "second@example.com", orderId: "155859" }),
    ].join("\n"),
  ]) {
    let fulfillmentCalls = 0;
    const { env } = createIngressEnv(async (input) => {
      const request = input instanceof Request ? input : new Request(input);
      if (new URL(request.url).pathname === "/internal/receipts/config") {
        return Response.json({
          settings: {
            allowedSenderEmail: "treasurer@purdue.edu",
            receiptToAddress: "purchases@purduephotoclub.org",
          },
        });
      }
      fulfillmentCalls += 1;
      return Response.json({ success: true });
    });
    const raw = createReceiptMimeEmail({
      body,
      fromHeader: "Club Treasurer <treasurer@purdue.edu>",
      pdfLines: createForwardedTooCoolPdfLines().map((line) =>
        line === "sampleid" ? "aPortiere" : line
      ),
    });
    const { message, rejections } = createEmailMessage({
      from: "treasurer@purdue.edu",
      raw,
    });

    await runEmailHandler(message, env);

    assert.equal(fulfillmentCalls, 0);
    assert.deepEqual(rejections, ["Receipt processing failed."]);
  }
});

test("email ingress rejects multiple receipt PDFs before fulfillment", async () => {
  let fulfillmentCalls = 0;
  const { env } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    if (new URL(request.url).pathname === "/internal/receipts/config") {
      return Response.json({
        settings: {
          allowedSenderEmail: "treasurer@purdue.edu",
          receiptToAddress: "purchases@purduephotoclub.org",
        },
      });
    }
    fulfillmentCalls += 1;
    return Response.json({ success: true });
  });
  const raw = createReceiptMimeEmail({
    body: createTooCoolEmailBody({ orderId: "155859" }),
    fromHeader: "Club Treasurer <treasurer@purdue.edu>",
    pdfCopies: 2,
    pdfLines: createForwardedTooCoolPdfLines(),
  });
  const { message, rejections } = createEmailMessage({
    from: "treasurer@purdue.edu",
    raw,
  });

  await runEmailHandler(message, env);

  assert.equal(fulfillmentCalls, 0);
  assert.deepEqual(rejections, ["Only one receipt PDF attachment is supported."]);
});

test("email ingress rejects an unconfigured forwarder before reading MIME", async () => {
  let rawRead = false;
  const { env } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    if (new URL(request.url).pathname === "/internal/receipts/config") {
      return Response.json({
        settings: {
          allowedSenderEmail: "treasurer@purdue.edu",
          receiptToAddress: "purchases@purduephotoclub.org",
        },
      });
    }
    throw new Error("Unauthorized email must not reach fulfillment.");
  });
  const rejections = [];
  const message = {
    from: "purchaser@purdue.edu",
    headers: new Headers({
      "authentication-results": "mx.cloudflare.net; dmarc=pass header.from=purdue.edu",
      "message-id": "<unconfigured-forwarder@example.com>",
    }),
    raw: {
      getReader() {
        rawRead = true;
        throw new Error("Unauthorized email must not be parsed.");
      },
    },
    rawSize: 1,
    setReject(reason) {
      rejections.push(reason);
    },
    to: "purchases@purduephotoclub.org",
  };

  await runEmailHandler(message, env);

  assert.equal(rawRead, false);
  assert.deepEqual(rejections, ["Unauthorized receipt sender."]);
});

test("email ingress requires the forwarded PDF attachment", async () => {
  const { env } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    if (new URL(request.url).pathname === "/internal/receipts/config") {
      return Response.json({
        settings: {
          allowedSenderEmail: "treasurer@purdue.edu",
          receiptToAddress: "purchases@purduephotoclub.org",
        },
      });
    }
    throw new Error("Email without a PDF must not reach fulfillment.");
  });
  const raw = Buffer.from([
    "From: Club Treasurer <treasurer@purdue.edu>",
    "To: purchases@purduephotoclub.org",
    "Message-ID: <forward-without-pdf@example.com>",
    "Subject: Fw: TooCOOL Order Confirmation",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Forwarded BOSO receipt without its attachment.",
  ].join("\r\n"));
  const { message, rejections } = createEmailMessage({
    from: "treasurer@purdue.edu",
    raw,
  });

  await runEmailHandler(message, env);

  assert.deepEqual(rejections, ["Receipt PDF attachment required."]);
});

test("email ingress requires one RFC 5322 From mailbox matching the envelope sender", async () => {
  const invalidFromHeaders = [
    "Other Sender <other.sender@example.com>",
    "Trusted Sender <trusted.sender@example.com>, Other Sender <other.sender@example.com>",
    "Team: trusted.sender@example.com;",
    [],
    [
      "Trusted Sender <trusted.sender@example.com>",
      "Other Sender <other.sender@example.com>",
    ],
  ];

  for (const fromHeader of invalidFromHeaders) {
    const calls = [];
    const { env } = createIngressEnv(async (input) => {
      const request = input instanceof Request ? input : new Request(input);
      const pathname = new URL(request.url).pathname;
      calls.push(`${request.method} ${pathname}`);
      if (pathname === "/internal/receipts/config") {
        return Response.json({
          settings: {
            allowedSenderEmail: "trusted.sender@example.com",
            receiptToAddress: "purchases@purduephotoclub.org",
          },
        });
      }
      return Response.json({ success: true });
    });
    const raw = createReceiptMimeEmail({ fromHeader });
    const { message, rejections } = createEmailMessage({ raw });

    await runEmailHandler(message, env);

    assert.deepEqual(rejections, [
      "Receipt From header does not match sender.",
    ]);
    assert.deepEqual(calls, ["GET /internal/receipts/config"]);
  }
});

test("email ingress uses a fresh last-known-good config only for transient config outages", async () => {
  for (const transientFailure of ["network", 429, 503]) {
    const calls = [];
    const { env, stored } = createIngressEnv(async (input) => {
      const request = input instanceof Request ? input : new Request(input);
      const pathname = new URL(request.url).pathname;
      calls.push(`${request.method} ${pathname}`);
      if (pathname === "/internal/receipts/config") {
        if (transientFailure === "network") {
          throw new Error("service binding unavailable");
        }
        return Response.json(
          { error: "temporarily unavailable" },
          { status: transientFailure },
        );
      }
      return Response.json({ success: true });
    });
    stored.set("receipt-ingress-config:v1", JSON.stringify({
      allowedSenderEmail: "trusted.sender@example.com",
      cachedAt: Date.now(),
      receiptToAddress: "purchases@purduephotoclub.org",
    }));
    const { message, rejections } = createEmailMessage();

    await runEmailHandler(message, env);

    assert.deepEqual(rejections, []);
    assert.deepEqual(calls, [
      "GET /internal/receipts/config",
      "POST /internal/receipts",
    ]);
  }
});

test("email ingress fails closed for stale or invalid cached config", async () => {
  const invalidCachedConfigs = [
    {
      allowedSenderEmail: "trusted.sender@example.com",
      cachedAt: Date.now() - 15 * 60 * 1_000 - 1,
      receiptToAddress: "purchases@purduephotoclub.org",
    },
    {
      allowedSenderEmail: "*@example.com",
      cachedAt: Date.now(),
      receiptToAddress: "purchases@purduephotoclub.org",
    },
    {
      allowedSenderEmail: "trusted.sender@example.com",
      cachedAt: Date.now(),
      receiptToAddress: "other@example.com",
    },
    {
      allowedSenderEmail: "trusted.sender@example.com",
      cachedAt: Date.now(),
      extra: "not allowed",
      receiptToAddress: "purchases@purduephotoclub.org",
    },
    {
      allowedSenderEmail: "trusted.sender@example.com",
      cachedAt: Date.now() + 60_000,
      receiptToAddress: "purchases@purduephotoclub.org",
    },
  ];

  for (const cachedConfig of invalidCachedConfigs) {
    let rawRead = false;
    const { env, stored } = createIngressEnv(async () =>
      Response.json({ error: "unavailable" }, { status: 503 }));
    stored.set("receipt-ingress-config:v1", JSON.stringify(cachedConfig));
    const rejections = [];
    const message = {
      from: "trusted.sender@example.com",
      headers: new Headers({
        "authentication-results": "mx.cloudflare.net; dmarc=pass header.from=example.com",
        "message-id": "<cache-fail-closed@example.com>",
      }),
      raw: {
        getReader() {
          rawRead = true;
          throw new Error("Invalid cache must fail before MIME parsing.");
        },
      },
      rawSize: 1,
      setReject(reason) {
        rejections.push(reason);
      },
      to: "purchases@purduephotoclub.org",
    };

    await runEmailHandler(message, env);

    assert.deepEqual(rejections, ["Receipt processing failed."]);
    assert.equal(rawRead, false);
  }
});

test("email ingress never uses cache for config auth, route, or live validation failures", async () => {
  const failures = [
    401,
    403,
    404,
    "oversized",
    {
      settings: {
        allowedSenderEmail: "*@example.com",
        receiptToAddress: "purchases@purduephotoclub.org",
      },
    },
    {
      settings: {
        allowedSenderEmail: "trusted.sender@example.com",
        receiptToAddress: "other@example.com",
      },
    },
  ];

  for (const failure of failures) {
    let rawRead = false;
    const { env, stored } = createIngressEnv(async () => {
      if (typeof failure === "number") {
        return Response.json({ error: "not available" }, { status: failure });
      }
      if (failure === "oversized") {
        return new Response(
          `${" ".repeat(4_097)}${JSON.stringify({
            settings: {
              allowedSenderEmail: "trusted.sender@example.com",
              receiptToAddress: "purchases@purduephotoclub.org",
            },
          })}`,
          { headers: { "content-type": "application/json" } },
        );
      }
      return Response.json(failure);
    });
    stored.set("receipt-ingress-config:v1", JSON.stringify({
      allowedSenderEmail: "trusted.sender@example.com",
      cachedAt: Date.now(),
      receiptToAddress: "purchases@purduephotoclub.org",
    }));
    const rejections = [];
    const message = {
      from: "trusted.sender@example.com",
      headers: new Headers({
        "authentication-results": "mx.cloudflare.net; dmarc=pass header.from=example.com",
        "message-id": "<no-cache-bypass@example.com>",
      }),
      raw: {
        getReader() {
          rawRead = true;
          throw new Error("Non-transient config failure must fail before MIME parsing.");
        },
      },
      rawSize: 1,
      setReject(reason) {
        rejections.push(reason);
      },
      to: "purchases@purduephotoclub.org",
    };

    await runEmailHandler(message, env);

    assert.deepEqual(rejections, ["Receipt processing failed."]);
    assert.equal(rawRead, false);
  }
});

test("email ingress rejects wildcard and multiple-sender dashboard configurations before reading MIME", async () => {
  for (const allowedSenderEmail of [
    "*@example.com",
    "first@example.com,second@example.com",
  ]) {
    let rawRead = false;
    const { env } = createIngressEnv(async () =>
      Response.json({
        settings: {
          allowedSenderEmail,
          receiptToAddress: "purchases@purduephotoclub.org",
        },
      }));
    const rejections = [];
    const message = {
      from: "trusted.sender@example.com",
      headers: new Headers({
        "authentication-results": "mx.cloudflare.net; dmarc=pass header.from=example.com",
        "message-id": "<receipt-invalid-config@example.com>",
      }),
      raw: {
        getReader() {
          rawRead = true;
          throw new Error("MIME must not be read for invalid sender config.");
        },
      },
      rawSize: 1,
      setReject(reason) {
        rejections.push(reason);
      },
      to: "purchases@purduephotoclub.org",
    };

    await runEmailHandler(message, env);

    assert.deepEqual(rejections, ["Receipt processing failed."]);
    assert.equal(rawRead, false);
  }
});

test("email ingress requires the purchases mailbox even when a legacy env value differs", async () => {
  let rawRead = false;
  const calls = [];
  const rateLimitKeys = [];
  const { env } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    calls.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({
      settings: {
        allowedSenderEmail: "trusted.sender@example.com",
        receiptToAddress: "purchases@purduephotoclub.org",
      },
    });
  }, {
    EMAIL_WORKER_RATE_LIMITER: {
      async limit({ key }) {
        rateLimitKeys.push(key);
        return { success: true };
      },
    },
    RECEIPT_TO_ADDRESS: "other@example.com",
  });
  const rejections = [];
  const message = {
    from: "trusted.sender@example.com",
    headers: new Headers({ "message-id": "<wrong-mailbox@example.com>" }),
    raw: {
      getReader() {
        rawRead = true;
        throw new Error("MIME must not be read for the wrong mailbox.");
      },
    },
    rawSize: 1,
    setReject(reason) {
      rejections.push(reason);
    },
    to: "other@example.com",
  };

  await runEmailHandler(message, env);

  assert.deepEqual(calls, []);
  assert.deepEqual(rateLimitKeys, []);
  assert.deepEqual(rejections, ["Unexpected receipt mailbox."]);
  assert.equal(rawRead, false);
});

test("email ingress rejects declared raw sizes above 10 MiB without buffering the message", async () => {
  let rawRead = false;
  const calls = [];
  const rateLimitKeys = [];
  const { env } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    calls.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({
      settings: {
        allowedSenderEmail: "trusted.sender@example.com",
        receiptToAddress: "purchases@purduephotoclub.org",
      },
    });
  }, {
    EMAIL_WORKER_RATE_LIMITER: {
      async limit({ key }) {
        rateLimitKeys.push(key);
        return { success: true };
      },
    },
  });
  const rejections = [];
  const message = {
    from: "trusted.sender@example.com",
    headers: new Headers({ "message-id": "<oversize@example.com>" }),
    raw: {
      getReader() {
        rawRead = true;
        throw new Error("Oversize email must not be buffered.");
      },
    },
    rawSize: 10 * 1024 * 1024 + 1,
    setReject(reason) {
      rejections.push(reason);
    },
    to: "purchases@purduephotoclub.org",
  };

  await runEmailHandler(message, env);

  assert.deepEqual(calls, []);
  assert.deepEqual(rateLimitKeys, []);
  assert.deepEqual(rejections, ["Receipt processing failed."]);
  assert.equal(rawRead, false);
});

test("email ingress rate limits the envelope sender before loading dashboard config", async () => {
  const calls = [];
  const rateLimitKeys = [];
  let rawRead = false;
  const { env } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    calls.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({
      settings: {
        allowedSenderEmail: "trusted.sender@example.com",
        receiptToAddress: "purchases@purduephotoclub.org",
      },
    });
  }, {
    EMAIL_WORKER_RATE_LIMITER: {
      async limit({ key }) {
        rateLimitKeys.push(key);
        return { success: false };
      },
    },
  });
  const rejections = [];
  const message = {
    from: "  TRUSTED.SENDER@EXAMPLE.COM ",
    headers: new Headers({
      "authentication-results": "mx.cloudflare.net; dmarc=pass header.from=example.com",
      "message-id": "<rate-limited@example.com>",
    }),
    raw: {
      getReader() {
        rawRead = true;
        throw new Error("Rate-limited email must not be buffered.");
      },
    },
    rawSize: 1,
    setReject(reason) {
      rejections.push(reason);
    },
    to: "purchases@purduephotoclub.org",
  };

  await runEmailHandler(message, env);

  assert.deepEqual(calls, []);
  assert.deepEqual(rateLimitKeys, ["email:trusted.sender@example.com"]);
  assert.deepEqual(rejections, ["Too many receipt emails."]);
  assert.equal(rawRead, false);
});

test("email ingress fails closed when the dashboard sender setting is null", async () => {
  const calls = [];
  let rawRead = false;
  const { env } = createIngressEnv(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    const pathname = new URL(request.url).pathname;
    calls.push(`${request.method} ${pathname}`);
    if (pathname === "/internal/receipts/config") {
      return Response.json({
        settings: {
          allowedSenderEmail: null,
          receiptToAddress: "purchases@purduephotoclub.org",
        },
      });
    }
    return Response.json({ success: true });
  });
  const rejections = [];
  const message = {
    from: "trusted.sender@example.com",
    headers: new Headers({
      "authentication-results": "mx.cloudflare.net; dmarc=pass header.from=example.com",
      "message-id": "<null-sender@example.com>",
    }),
    raw: {
      getReader() {
        rawRead = true;
        throw new Error("Null sender config must fail before MIME parsing.");
      },
    },
    rawSize: 1,
    setReject(reason) {
      rejections.push(reason);
    },
    to: "purchases@purduephotoclub.org",
  };

  await runEmailHandler(message, env);

  assert.deepEqual(rejections, ["Receipt processing failed."]);
  assert.deepEqual(calls, ["GET /internal/receipts/config"]);
  assert.equal(rawRead, false);
});

test("email ingress rejects missing or failed Authentication-Results without charging the authenticated sender bucket", async () => {
  const calls = [];
  const rateLimitKeys = [];
  const { env } = createIngressEnv(async (input) => {
    calls.push(new URL((input instanceof Request ? input : new Request(input)).url).pathname);
    return Response.json({ success: true });
  }, {
    EMAIL_WORKER_RATE_LIMITER: {
      async limit({ key }) {
        rateLimitKeys.push(key);
        return { success: true };
      },
    },
  });

  const missingAuth = createEmailMessage({ authenticationResults: "" });
  await runEmailHandler(missingAuth.message, env);
  assert.deepEqual(missingAuth.rejections, ["Email sender authentication failed."]);

  const failedDmarc = createEmailMessage({
    authenticationResults: "mx.cloudflare.net; spf=pass smtp.mailfrom=example.com; dmarc=fail header.from=example.com",
  });
  await runEmailHandler(failedDmarc.message, env);
  assert.deepEqual(failedDmarc.rejections, ["Email sender authentication failed."]);

  assert.deepEqual(calls, []);
  assert.deepEqual(rateLimitKeys, [
    "email:unauth:trusted.sender@example.com",
    "email:unauth:trusted.sender@example.com",
  ]);
});

test("receipt parser ignores injected purchase text in shipping details and rejects invoice total mismatch", () => {
  const injectedShipping = createForwardedTooCoolPdfLines();
  injectedShipping.splice(
    injectedShipping.indexOf("United States Of America"),
    0,
    "1 Facilities Access F26 20.00 0.00 0.00 20.00",
  );
  const receipt = parseTooCoolReceiptText(injectedShipping.join("\n"));
  assert.equal(receipt.lineItems.length, 2);

  const mismatchedTotal = createForwardedTooCoolPdfLines().map((line) =>
    line === "PAID 30.00" ? "PAID 10.00" : line,
  );
  assert.throws(
    () => parseTooCoolReceiptText(mismatchedTotal.join("\n")),
    /do not match the invoice total/,
  );
});

test("receipt parser treats negative sub-dollar line items as non-fulfillable", () => {
  assert.throws(
    () => parseTooCoolReceiptText(createReceiptText("1 Membership -0.50 0.00 0.00 -0.50")),
    /does not contain any supported line items/,
  );
});

test("email body parser rejects duplicate Order Number labels injected in Shipping Name but allows trailing signature Email", () => {
  const spoofedBody = [
    "ATTENTION: TooCOOL Order Confirmation",
    "Customer: Attacker, Eve",
    "Order Date: 1/1/2026",
    "Shipping Name: Eve Order Number: 12345 Email: attacker@evil.example",
    "Order Number: 12345",
    "Email: victim@purdue.edu",
  ].join("\n");
  assert.throws(
    () => extractTooCoolCustomerEmail({ text: spoofedBody }, "12345"),
    /Missing TooCOOL customer email/,
  );

  const forwardedWithSignature = [
    "ATTENTION: TooCOOL Order Confirmation",
    "Customer: Doe, Jane",
    "Order Date: 1/1/2026",
    "Shipping Name: Jane Doe",
    "Order Number: 12345",
    "Email: jdoe42@purdue.edu",
    "--",
    "Club Treasurer",
    "Email: treasurer@purduephotoclub.org",
  ].join("\n");
  assert.equal(
    extractTooCoolCustomerEmail({ text: forwardedWithSignature }, "12345"),
    "jdoe42@purdue.edu",
  );
});

test("receipt parser supports international shipping addresses and discount rows while rejecting spoofed PAID or forged auth headers", async () => {
  const intlLines = createForwardedTooCoolPdfLines().map((line) =>
    line === "United States Of America" ? "Canada" : line,
  );
  const intlReceipt = parseTooCoolReceiptText(intlLines.join("\n"));
  assert.equal(intlReceipt.lineItems.length, 2);

  const discountedLines = createForwardedTooCoolPdfLines().map((line) =>
    line === "PAID 30.00" ? "PAID 25.00" : line,
  );
  discountedLines.splice(
    discountedLines.indexOf("PAID 25.00"),
    0,
    "1 Promo Discount -5.00 0.00 0.00 -5.00",
  );
  const discountedReceipt = parseTooCoolReceiptText(discountedLines.join("\n"));
  assert.equal(discountedReceipt.lineItems.length, 2);

  const spoofedPaid = createForwardedTooCoolPdfLines();
  spoofedPaid.splice(
    spoofedPaid.indexOf("United States Of America"),
    0,
    "1 Facilities Access F26 20.00 0.00 0.00 20.00",
    "PAID 20.00",
  );
  assert.throws(
    () => parseTooCoolReceiptText(spoofedPaid.join("\n")),
    /conflicting PAID totals/,
  );

  const { env } = createIngressEnv(async () => Response.json({ success: true }));
  // Forged downstream comma-joined header + missing header.from must be rejected.
  const forged = createEmailMessage({
    authenticationResults:
      "mx.cloudflare.net; spf=fail smtp.mailfrom=evil.example, attacker.example; dmarc=pass header.from=example.com",
  });
  await runEmailHandler(forged.message, env);
  assert.deepEqual(forged.rejections, ["Email sender authentication failed."]);

  const missingHeaderFrom = createEmailMessage({
    authenticationResults: "mx.cloudflare.net; dmarc=pass",
  });
  await runEmailHandler(missingHeaderFrom.message, env);
  assert.deepEqual(missingHeaderFrom.rejections, ["Email sender authentication failed."]);
});
