import { readFileSync, writeFileSync, existsSync } from "fs";
import { generateProof } from "./prove.js";
import { API_URL } from "./config.js";

interface Credit {
  nullifier: string;
  secret: string;
  commitment: string;
  spent: boolean;
  token?: string;        // conversation bearer token
  tokenBalance?: number; // remaining USD balance
  tokenExpiry?: number;  // Unix ms
}

function loadCredits(): Credit[] {
  if (!existsSync("credits.json")) return [];
  return JSON.parse(readFileSync("credits.json", "utf-8"));
}

function saveCredits(credits: Credit[]) {
  writeFileSync("credits.json", JSON.stringify(credits, null, 2));
}

export async function chat(message: string) {
  const credits = loadCredits();

  // ─── Mode 1: Find credit with valid conversation token ────
  const tokenCredit = credits.find(
    (c) =>
      !c.spent &&
      c.token &&
      (c.tokenBalance ?? 0) > 0 &&
      (c.tokenExpiry ?? 0) > Date.now(),
  );

  if (tokenCredit) {
    console.log(`Using conversation token (balance: $${tokenCredit.tokenBalance!.toFixed(4)})`);

    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenCredit.token}`,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: message }],
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      // If token expired/invalid, clear it and fall through to proof flow
      if (response.status === 401 || response.status === 402) {
        console.log("Token expired or depleted — starting new conversation...");
        tokenCredit.spent = true;
        tokenCredit.token = undefined;
        tokenCredit.tokenBalance = undefined;
        tokenCredit.tokenExpiry = undefined;
        saveCredits(credits);
        // Recursive call will take the proof path
        return chat(message);
      }
      throw new Error(`API error ${response.status}: ${err}`);
    }

    const data = await response.json();
    console.log("\n=== Response ===");
    console.log(data.choices[0].message.content);

    // Update token balance from response headers
    const balance = response.headers.get("x-conversation-balance");
    const spent = response.headers.get("x-conversation-spent");
    const ended = response.headers.get("x-conversation-ended");

    if (balance !== null) {
      tokenCredit.tokenBalance = parseFloat(balance);
      console.log(`\n(Balance: $${tokenCredit.tokenBalance.toFixed(4)}${spent ? ` | Spent: $${spent}` : ""})`);
    }

    if (ended === "true") {
      console.log("(Conversation ended — next message will start a new one)");
      tokenCredit.spent = true;
    }

    saveCredits(credits);
    return;
  }

  // ─── Mode 2: Proof-based flow (start new conversation) ────
  const credit = credits.find((c) => !c.spent);
  if (!credit) {
    console.error("No unspent credits. Run `buy` first.");
    process.exit(1);
  }

  console.log(`Starting new conversation with commitment: ${credit.commitment.slice(0, 20)}...`);

  const { proofHex, nullifierHashHex, rootHex, depth } =
    await generateProof(credit);

  console.log("Sending proof + first message to API...");
  const response = await fetch(`${API_URL}/v1/chat/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      proof: proofHex,
      nullifier_hash: nullifierHashHex,
      root: rootHex,
      depth,
      messages: [{ role: "user", content: message }],
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`API error ${response.status}: ${err}`);
  }

  const data = await response.json();

  // Store conversation token on the credit
  credit.token = data.token;
  credit.tokenBalance = data.balanceRemaining;
  credit.tokenExpiry = data.expiresAt;
  saveCredits(credits);

  if (data.response) {
    console.log("\n=== Response ===");
    console.log(data.response.choices[0].message.content);
    console.log(`\n(Conversation started | Balance: $${data.balanceRemaining.toFixed(4)})`);
  } else {
    console.log(`\n(Conversation started | Balance: $${data.balanceRemaining.toFixed(4)})`);
    if (data.veniceError) {
      console.log(`Venice error: ${data.veniceError} — retry with: chat "${message}"`);
    }
  }
}
