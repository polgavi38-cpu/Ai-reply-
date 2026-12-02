import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();

// Needed so req.protocol detects "https" properly behind Render's proxy
app.set('trust proxy', 1);

function getAiClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({ apiKey });
}

// Keep rawBody for Paystack webhook signature verification
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(express.static(path.join(__dirname, 'public')));

function buildSystemInstruction({ businessName, businessType, city, contactInfo }) {
  return `You are an expert customer experience manager writing Google Maps review replies on behalf of ${businessName}, a ${businessType} located in ${city}.

Your goal is to write warm, authentic, human-sounding replies that build trust with future customers reading Google Maps and encourage repeat visits.

RULES:
1. Always address the reviewer by their first name if provided.
2. Reference at least one specific detail from their review (e.g., a dish they ordered, a staff member, wait time, cleanliness) so it never sounds like a generic bot.
3. Keep replies concise: 2–4 sentences max.
4. Tone matching:
   - 4–5 Stars: Warm, appreciative, upbeat. Invite them back naturally.
   - 3 Stars: Thank them, acknowledge what went well, and warmly invite feedback on what could make their next visit a 5-star experience.
   - 1–2 Stars: Stay calm, empathetic, and professional. Never argue or get defensive. Apologize for falling short of their expectations and invite them to reach out privately at ${contactInfo} so the manager can make it right.
5. Language & Style: Match the language/style of the review (e.g., natural Kenyan English, US/UK English, or Swahili/Sheng phrases if the customer used them, while keeping it professional). Do not use overly corporate buzzwords ("We strive for excellence", "Your feedback is valuable").
6. Never invent facts, discounts, or promises that weren't mentioned.

INPUT FORMAT:
Reviewer Name: [Name]
Rating: [1-5 Stars]
Review Text: [Text]

OUTPUT:
Provide only the ready-to-paste reply text.`;
}

// Health check for Render
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    paystackConfigured: Boolean(process.env.PAYSTACK_SECRET_KEY?.trim()),
  });
});

// 1) AI Review Reply Endpoint
app.post('/api/generate-reply', async (req, res) => {
  try {
    const ai = getAiClient();
    if (!ai) {
      return res.status(500).json({
        error: 'GEMINI_API_KEY is missing. Add it in Render -> Environment Variables.',
      });
    }

    const {
      businessName,
      businessType,
      city,
      contactInfo,
      reviewerName,
      rating,
      reviewText,
    } = req.body || {};

    const cleanBusinessName = String(businessName || '').trim();
    const cleanBusinessType = String(businessType || '').trim();
    const cleanCity = String(city || '').trim();
    const cleanReviewText = String(reviewText || '').trim();
    const numericRating = Number(rating);

    if (!cleanBusinessName || !cleanBusinessType || !cleanCity || !cleanReviewText) {
      return res.status(400).json({
        error: 'Please fill in Business Name, Business Type, City, and Review Text.',
      });
    }

    if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
      return res.status(400).json({ error: 'Star rating must be between 1 and 5.' });
    }

    const systemInstruction = buildSystemInstruction({
      businessName: cleanBusinessName,
      businessType: cleanBusinessType,
      city: cleanCity,
      contactInfo: String(contactInfo || 'our front desk').trim(),
    });

    const userInput = [
      `Reviewer Name: ${String(reviewerName || 'Valued Customer').trim()}`,
      `Rating: ${numericRating} Stars`,
      `Review Text: ${cleanReviewText}`,
    ].join('\n');

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: userInput,
      config: {
        systemInstruction,
      },
    });

    const reply = response?.text?.trim();
    if (!reply) {
      return res.status(502).json({ error: 'Gemini returned an empty reply. Please try again.' });
    }

    res.json({ reply });
  } catch (err) {
    console.error('Gemini error:', err);
    res.status(500).json({
      error: err?.message || 'Failed to generate reply. Check your GEMINI_API_KEY in Render.',
    });
  }
});

// 2) Paystack Checkout Initialization (KES 2,500/month - M-Pesa & Cards)
app.post('/api/paystack/initialize', async (req, res) => {
  try {
    const secret = process.env.PAYSTACK_SECRET_KEY?.trim();
    if (!secret) {
      return res.status(400).json({
        error: 'PAYSTACK_SECRET_KEY is not set yet in Render Environment Variables.',
      });
    }

    const email = String(req.body?.email || '').trim();
    const businessName = String(req.body?.businessName || 'Unknown Business').trim();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    const baseUrl =
      process.env.PUBLIC_URL?.trim() ||
      process.env.RENDER_EXTERNAL_URL?.trim() ||
      `${req.protocol}://${req.get('host')}`;

    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email,
        amount: 2500 * 100, // KES 2,500 in cents
        currency: 'KES',
        channels: ['mobile_money', 'card'],
        callback_url: `${baseUrl.replace(/\/$/, '')}/?payment=success`,
        metadata: {
          businessName,
          plan: 'monthly_kes_2500',
        },
      }),
    });

    const data = await response.json();
    if (!response.ok || !data?.status || !data?.data?.authorization_url) {
      return res.status(400).json({
        error: data?.message || 'Paystack initialization failed.',
      });
    }

    res.json({ authorization_url: data.data.authorization_url });
  } catch (err) {
    console.error('Paystack init error:', err);
    res.status(500).json({ error: 'Failed to connect to Paystack. Please try again.' });
  }
});

// 3) Paystack Webhook Listener
app.post('/api/paystack/webhook', (req, res) => {
  const secret = process.env.PAYSTACK_SECRET_KEY?.trim();
  const signature = req.headers['x-paystack-signature'];

  if (!secret || typeof signature !== 'string' || !req.rawBody) {
    return res.sendStatus(400);
  }

  const expectedHex = crypto
    .createHmac('sha512', secret)
    .update(req.rawBody)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const receivedBuf = Buffer.from(signature, 'utf8');

  if (
    expectedBuf.length !== receivedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, receivedBuf)
  ) {
    return res.sendStatus(401);
  }

  const event = req.body;
  if (event?.event === 'charge.success') {
    const { customer, metadata, amount, reference } = event.data || {};
    console.log('Payment confirmed:', {
      email: customer?.email,
      business: metadata?.businessName,
      amountKES: typeof amount === 'number' ? amount / 100 : null,
      reference,
    });
  }

  res.sendStatus(200);
});

app.listen(PORT, () => {
  console.log(`ReviewReply AI running on port ${PORT} (model: ${GEMINI_MODEL})`);
});