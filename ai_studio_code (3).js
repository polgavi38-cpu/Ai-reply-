import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { GoogleGenAI } from '@google/genai';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const TRIAL_DAYS = 7;
const PRO_DAYS = 30;
const PLAN_AMOUNT_KES = 2500;

app.set('trust proxy', 1);

// Initialize Firebase Admin SDK safely
let adminAuth = null;
let adminDb = null;
let firebaseAdminError = null;

function initFirebaseAdmin() {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (!rawJson) {
    firebaseAdminError = 'FIREBASE_SERVICE_ACCOUNT_JSON is missing in Environment Variables.';
    return;
  }

  try {
    const serviceAccount = JSON.parse(rawJson);
    if (serviceAccount.private_key) {
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    }

    const firebaseApp = getApps().length
      ? getApps()[0]
      : initializeApp({ credential: cert(serviceAccount) });

    adminAuth = getAuth(firebaseApp);
    adminDb = getFirestore(firebaseApp);
    firebaseAdminError = null;
  } catch (err) {
    firebaseAdminError = `Invalid FIREBASE_SERVICE_ACCOUNT_JSON: ${err.message}`;
    console.error(firebaseAdminError);
  }
}

initFirebaseAdmin();

function getAiClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({ apiKey });
}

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

// Verify Firebase ID token middleware
async function requireAuth(req, res, next) {
  if (!adminAuth) {
    return res.status(500).json({
      error: firebaseAdminError || 'Firebase Admin is not configured on the server.',
    });
  }

  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Please sign in to continue.' });
  }

  const idToken = header.slice(7).trim();
  if (!idToken) {
    return res.status(401).json({ error: 'Missing authentication token.' });
  }

  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    req.user = {
      uid: decoded.uid,
      email: decoded.email || '',
      name: decoded.name || '',
    };
    next();
  } catch (_err) {
    return res.status(401).json({ error: 'Session expired. Please sign in again.' });
  }
}

// Track 7-day trial & Pro subscription in Firestore (fails gracefully if Firestore isn't enabled yet)
async function getOrCreateSubscription(user) {
  const now = Date.now();
  const fallback = { status: 'trial', daysLeft: TRIAL_DAYS, firestoreActive: false };

  if (!adminDb) return fallback;

  try {
    const userRef = adminDb.collection('users').doc(user.uid);
    const snap = await userRef.get();

    let data;
    if (!snap.exists) {
      data = {
        email: user.email,
        name: user.name,
        createdAt: now,
        trialEndsAt: now + TRIAL_DAYS * 24 * 60 * 60 * 1000,
        paidUntil: 0,
        plan: 'trial',
      };
      await userRef.set(data);
    } else {
      data = snap.data() || {};
    }

    const paidUntil = Number(data.paidUntil || 0);
    const trialEndsAt = Number(data.trialEndsAt || 0);

    if (paidUntil > now) {
      return {
        status: 'active',
        daysLeft: Math.ceil((paidUntil - now) / (24 * 60 * 60 * 1000)),
        firestoreActive: true,
      };
    }

    if (trialEndsAt > now) {
      return {
        status: 'trial',
        daysLeft: Math.ceil((trialEndsAt - now) / (24 * 60 * 60 * 1000)),
        firestoreActive: true,
      };
    }

    return { status: 'expired', daysLeft: 0, firestoreActive: true };
  } catch (err) {
    console.warn('Firestore unavailable (continuing in trial fallback):', err.message);
    return fallback;
  }
}

// Health check
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    paystackConfigured: Boolean(process.env.PAYSTACK_SECRET_KEY?.trim()),
    firebaseAdminConfigured: Boolean(adminAuth),
    firebaseClientConfigured: Boolean(
      process.env.FIREBASE_API_KEY?.trim() &&
        process.env.FIREBASE_AUTH_DOMAIN?.trim() &&
        process.env.FIREBASE_PROJECT_ID?.trim() &&
        process.env.FIREBASE_APP_ID?.trim()
    ),
  });
});

// Public Firebase Web config (safe to expose to browser)
app.get('/api/firebase-config', (_req, res) => {
  const apiKey = process.env.FIREBASE_API_KEY?.trim();
  const authDomain = process.env.FIREBASE_AUTH_DOMAIN?.trim();
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const appId = process.env.FIREBASE_APP_ID?.trim();

  if (!apiKey || !authDomain || !projectId || !appId) {
    return res.json({ configured: false });
  }

  res.json({
    configured: true,
    config: { apiKey, authDomain, projectId, appId },
  });
});

// Get signed-in user's trial / subscription status
app.get('/api/me', requireAuth, async (req, res) => {
  const subscription = await getOrCreateSubscription(req.user);
  res.json({ user: req.user, subscription });
});

// 1) Protected AI Review Reply Endpoint
app.post('/api/generate-reply', requireAuth, async (req, res) => {
  try {
    const subscription = await getOrCreateSubscription(req.user);
    if (subscription.status === 'expired') {
      return res.status(402).json({
        error: `Your ${TRIAL_DAYS}-day free trial has ended. Subscribe (KES ${PLAN_AMOUNT_KES}/mo) to continue.`,
      });
    }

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

    res.json({ reply, subscription });
  } catch (err) {
    console.error('Gemini error:', err);
    res.status(500).json({
      error: err?.message || 'Failed to generate reply. Check your GEMINI_API_KEY in Render.',
    });
  }
});

// 2) Protected Paystack Checkout Initialization (KES 2,500/month)
app.post('/api/paystack/initialize', requireAuth, async (req, res) => {
  try {
    const secret = process.env.PAYSTACK_SECRET_KEY?.trim();
    if (!secret) {
      return res.status(400).json({
        error: 'PAYSTACK_SECRET_KEY is not set yet in Render Environment Variables.',
      });
    }

    const email = String(req.body?.email || req.user.email || '').trim();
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
        amount: PLAN_AMOUNT_KES * 100,
        currency: 'KES',
        channels: ['mobile_money', 'card'],
        callback_url: `${baseUrl.replace(/\/$/, '')}/?payment=success`,
        metadata: {
          uid: req.user.uid,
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

// 3) Paystack Webhook Listener (Unlocks 30 days of Pro in Firestore)
app.post('/api/paystack/webhook', async (req, res) => {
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
    const { customer, metadata, amount, currency, reference } = event.data || {};
    const uid = metadata?.uid;

    console.log('Payment confirmed:', {
      uid,
      email: customer?.email,
      business: metadata?.businessName,
      amountKES: typeof amount === 'number' ? amount / 100 : null,
      reference,
    });

    if (
      adminDb &&
      uid &&
      currency === 'KES' &&
      Number(amount) >= PLAN_AMOUNT_KES * 100
    ) {
      try {
        const now = Date.now();
        const userRef = adminDb.collection('users').doc(uid);
        const snap = await userRef.get();
        const currentPaidUntil = Number(snap.data()?.paidUntil || 0);
        const baseTime = currentPaidUntil > now ? currentPaidUntil : now;

        await userRef.set(
          {
            plan: 'pro',
            paidUntil: baseTime + PRO_DAYS * 24 * 60 * 60 * 1000,
            lastPaymentRef: reference || '',
            updatedAt: now,
          },
          { merge: true }
        );
      } catch (err) {
        console.error('Failed to update Firestore subscription:', err);
      }
    }
  }

  res.sendStatus(200);
});

app.listen(PORT, () => {
  console.log(`ReviewReply AI running on port ${PORT} (model: ${GEMINI_MODEL})`);
});