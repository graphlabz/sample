import type { Express, Request, Response, NextFunction } from "express";
import type { Server } from "http";
import { storage } from "./storage";
import { api } from "@shared/routes";
import { z } from "zod";
import { CREDIT_PACKS, getCreditPackById, getCreditPackByPrice, type CreditPackId, calculateTotalWithFees } from "@shared/pricing";

// ============================================
// RATE LIMITING - In-memory sliding window
// ============================================
interface RateLimitEntry {
  timestamps: number[];
  blocked: boolean;
  blockedUntil?: number;
}

const rateLimitStore = new Map<string, RateLimitEntry>();

// Cleanup stale entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  const oneHourAgo = now - 60 * 60 * 1000;
  for (const [key, entry] of rateLimitStore.entries()) {
    entry.timestamps = entry.timestamps.filter(ts => ts > oneHourAgo);
    if (entry.timestamps.length === 0 && (!entry.blocked || (entry.blockedUntil && entry.blockedUntil < now))) {
      rateLimitStore.delete(key);
    }
  }
}, 5 * 60 * 1000);

function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  blockDurationMs?: number;
  keyGenerator?: (req: Request) => string;
}) {
  const { windowMs, maxRequests, blockDurationMs = 60000, keyGenerator } = options;
  
  return (req: Request, res: Response, next: NextFunction) => {
    const key = keyGenerator 
      ? keyGenerator(req) 
      : `${req.ip}-${req.path}`;
    
    const now = Date.now();
    let entry = rateLimitStore.get(key);
    
    if (!entry) {
      entry = { timestamps: [], blocked: false };
      rateLimitStore.set(key, entry);
    }
    
    // Check if currently blocked
    if (entry.blocked && entry.blockedUntil && entry.blockedUntil > now) {
      const retryAfter = Math.ceil((entry.blockedUntil - now) / 1000);
      res.setHeader('Retry-After', retryAfter.toString());
      return res.status(429).json({ 
        success: false, 
        message: 'Too many requests. Please try again later.',
        retryAfter 
      });
    }
    
    // Unblock if block period has passed
    if (entry.blocked && entry.blockedUntil && entry.blockedUntil <= now) {
      entry.blocked = false;
      entry.blockedUntil = undefined;
    }
    
    // Clean old timestamps outside window
    const windowStart = now - windowMs;
    entry.timestamps = entry.timestamps.filter(ts => ts > windowStart);
    
    // Check rate limit
    if (entry.timestamps.length >= maxRequests) {
      entry.blocked = true;
      entry.blockedUntil = now + blockDurationMs;
      const retryAfter = Math.ceil(blockDurationMs / 1000);
      res.setHeader('Retry-After', retryAfter.toString());
      return res.status(429).json({ 
        success: false, 
        message: 'Rate limit exceeded. Please wait before trying again.',
        retryAfter 
      });
    }
    
    // Add current request timestamp
    entry.timestamps.push(now);
    next();
  };
}

// Rate limiters for different endpoints
const calculationLimiter = createRateLimiter({
  windowMs: 60 * 1000,  // 1 minute window
  maxRequests: 30,      // 30 calculations per minute
  blockDurationMs: 60 * 1000,
  keyGenerator: (req) => `calc-${req.params.userId || req.body.userId || req.ip}`
});

const creditOperationLimiter = createRateLimiter({
  windowMs: 60 * 1000,  // 1 minute window
  maxRequests: 10,      // 10 credit operations per minute
  blockDurationMs: 2 * 60 * 1000,
  keyGenerator: (req) => `credit-${req.params.userId || req.body.userId || req.ip}`
});

const paymentLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,  // 5 minute window
  maxRequests: 5,           // 5 payment attempts per 5 minutes
  blockDurationMs: 10 * 60 * 1000,
  keyGenerator: (req) => `payment-${req.body.userId || req.ip}`
});

// ============================================
// INPUT VALIDATION HELPERS
// ============================================
function sanitizeUserId(userId: string | undefined): string | null {
  if (!userId || typeof userId !== 'string') return null;
  // Firebase UIDs are alphanumeric, 28 chars
  const sanitized = userId.trim().slice(0, 128);
  if (!/^[a-zA-Z0-9_-]+$/.test(sanitized)) return null;
  return sanitized;
}

function validatePositiveInteger(value: unknown, max: number = 1000000): number | null {
  const num = parseInt(String(value), 10);
  if (isNaN(num) || num < 0 || num > max || !Number.isFinite(num)) return null;
  return num;
}

function validatePositiveNumber(value: unknown, max: number = 100000): number | null {
  const num = parseFloat(String(value));
  if (isNaN(num) || num < 0 || num > max || !Number.isFinite(num)) return null;
  return num;
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Rate-limited estimate creation endpoint
  app.post(api.estimates.create.path, calculationLimiter, async (req, res) => {
    try {
      const input = api.estimates.create.input.parse(req.body);
      const estimate = await storage.createEstimate(input);
      res.status(201).json(estimate);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      throw err;
    }
  });

  app.get(api.estimates.list.path, async (req, res) => {
    const estimates = await storage.getEstimates();
    res.json(estimates);
  });

  app.post(api.savedEstimates.create.path, async (req, res) => {
    try {
      const input = api.savedEstimates.create.input.parse(req.body);
      const estimate = await storage.createSavedEstimate(input);
      res.status(201).json(estimate);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      throw err;
    }
  });

  app.get(api.savedEstimates.list.path, async (req, res) => {
    const estimates = await storage.getSavedEstimates();
    res.json(estimates);
  });

  app.delete('/api/saved-estimates/:id', async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ message: 'Invalid ID' });
      }
      const deleted = await storage.deleteSavedEstimate(id);
      if (!deleted) {
        return res.status(404).json({ message: 'Estimate not found' });
      }
      res.json({ success: true });
    } catch (err) {
      throw err;
    }
  });

  app.patch('/api/saved-estimates/:id', async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { name } = req.body;
      if (isNaN(id) || !name) {
        return res.status(400).json({ message: 'Invalid request' });
      }
      const updated = await storage.renameSavedEstimate(id, name);
      if (!updated) {
        return res.status(404).json({ message: 'Estimate not found' });
      }
      res.json(updated);
    } catch (err) {
      throw err;
    }
  });

  // Pricing Templates Routes
  app.post('/api/pricing-templates', async (req, res) => {
    try {
      const { userId, name, globalMultiplier, rateWeights } = req.body;
      if (!userId || !name) {
        return res.status(400).json({ message: 'userId and name are required' });
      }
      const template = await storage.createPricingTemplate({
        userId,
        name,
        globalMultiplier: globalMultiplier || 1,
        rateWeights: rateWeights || {
          styleWeight: 1,
          visualDetailWeight: 1,
          mixStyleWeight: 1,
          expertiseWeight: 1,
          placementWeight: 1,
          sizeWeight: 1,
        },
      });
      res.status(201).json(template);
    } catch (err) {
      throw err;
    }
  });

  app.get('/api/pricing-templates/:userId', async (req, res) => {
    try {
      const { userId } = req.params;
      if (!userId) {
        return res.status(400).json({ message: 'userId is required' });
      }
      const templates = await storage.getPricingTemplates(userId);
      res.json(templates);
    } catch (err) {
      throw err;
    }
  });

  app.patch('/api/pricing-templates/:id', async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { userId, name } = req.body;
      if (isNaN(id) || !userId || !name) {
        return res.status(400).json({ message: 'Invalid request' });
      }
      const updated = await storage.updatePricingTemplateName(id, userId, name);
      if (!updated) {
        return res.status(404).json({ message: 'Template not found' });
      }
      res.json(updated);
    } catch (err) {
      throw err;
    }
  });

  app.delete('/api/pricing-templates/:id', async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { userId } = req.body;
      if (isNaN(id) || !userId) {
        return res.status(400).json({ message: 'Invalid request' });
      }
      const deleted = await storage.deletePricingTemplate(id, userId);
      if (!deleted) {
        return res.status(404).json({ message: 'Template not found' });
      }
      res.json({ success: true });
    } catch (err) {
      throw err;
    }
  });

  // User Credits Routes
  app.get('/api/credits/:userId', async (req, res) => {
    try {
      const sanitizedUserId = sanitizeUserId(req.params.userId);
      if (!sanitizedUserId) {
        return res.status(400).json({ message: 'Invalid userId' });
      }
      const credits = await storage.getUserCredits(sanitizedUserId);
      res.json(credits);
    } catch (err) {
      throw err;
    }
  });

  // Initialize user credits - grants 200 starter credits on FIRST creation only
  // Balance can only be modified through verified channels (payments, rewards, deductions)
  // IDEMPOTENT: If user already has firstLoginRewardGranted=true, no bonus is given
  app.post('/api/credits', creditOperationLimiter, async (req, res) => {
    try {
      const sanitizedUserId = sanitizeUserId(req.body.userId);
      if (!sanitizedUserId) {
        return res.status(400).json({ message: 'Invalid userId' });
      }
      
      // Server-side constants (never trust client values)
      const INITIAL_SIGNUP_BONUS = 200;
      
      const { hasSeenCreditsPanel } = req.body;
      
      const existingCredits = await storage.getUserCredits(sanitizedUserId);
      
      // Determine if this is a brand new user (no existing credits record)
      const isNewUser = !existingCredits;
      
      // For NEW users: grant 200 starter credits and mark firstLoginRewardGranted
      // For EXISTING users: preserve their balance - NEVER grant bonus again if already granted
      let balance: number;
      let rewards: { firstLoginRewardGranted: boolean; lastDailyRewardDate: string | null };
      let bonusGrantedThisRequest = false;
      
      if (isNewUser) {
        // NEW USER: Grant 200 starter credits (ONE-TIME ONLY)
        balance = INITIAL_SIGNUP_BONUS;
        rewards = { firstLoginRewardGranted: true, lastDailyRewardDate: null };
        bonusGrantedThisRequest = true;
        console.log(`[Credits] New user ${sanitizedUserId} - granting ${INITIAL_SIGNUP_BONUS} starter credits`);
      } else {
        // EXISTING USER: Preserve their balance exactly as stored
        balance = existingCredits.balance;
        rewards = existingCredits.rewards || { firstLoginRewardGranted: true, lastDailyRewardDate: null };
        
        // IDEMPOTENT CHECK: If firstLoginRewardGranted is already true, NEVER grant again
        // This prevents replay attacks or client manipulation
        if (rewards.firstLoginRewardGranted) {
          // Already received bonus - return existing data unchanged
          return res.json({ ...existingCredits, isNewUser: false, bonusAlreadyGranted: true });
        } else {
          // Edge case: record exists but somehow firstLoginRewardGranted is false
          // This should be rare, but grant the bonus now to ensure user isn't shortchanged
          balance += INITIAL_SIGNUP_BONUS;
          rewards.firstLoginRewardGranted = true;
          bonusGrantedThisRequest = true;
          console.log(`[Credits] Existing user ${sanitizedUserId} missing bonus flag - granting ${INITIAL_SIGNUP_BONUS} now (one-time fix)`);
        }
      }
      
      const credits = await storage.createOrUpdateUserCredits(sanitizedUserId, {
        balance,
        rewards,
        referralStats: existingCredits?.referralStats || { totalReferrals: 0, totalEarned: 0 },
        processedReferrals: existingCredits?.processedReferrals,
        hasSeenCreditsPanel: hasSeenCreditsPanel ?? existingCredits?.hasSeenCreditsPanel ?? false,
      });
      
      res.json({ ...credits, isNewUser, bonusGrantedThisRequest });
    } catch (err) {
      throw err;
    }
  });

  // DISABLED: Direct balance manipulation is a security risk
  // Balance should only be modified through verified channels:
  // - Payment verification (PayMongo webhook/verify endpoint)
  // - Server-side reward claims (/claim-daily, /referral)
  // - Credit deductions (/deduct with validation)
  app.patch('/api/credits/:userId/balance', (_req, res) => {
    return res.status(403).json({ 
      success: false, 
      message: 'Direct balance modification is disabled for security. Use verified channels.' 
    });
  });

  app.post('/api/credits/:userId/referral', creditOperationLimiter, async (req, res) => {
    try {
      const sanitizedUserId = sanitizeUserId(req.params.userId);
      const sanitizedReferredUserId = sanitizeUserId(req.body.referredUserId);
      if (!sanitizedUserId || !sanitizedReferredUserId) {
        return res.status(400).json({ message: 'Invalid userId format' });
      }
      
      // Prevent self-referral
      if (sanitizedUserId === sanitizedReferredUserId) {
        return res.status(400).json({ success: false, message: 'Cannot refer yourself' });
      }
      
      const userId = sanitizedUserId;
      const referredUserId = sanitizedReferredUserId;
      
      // Server-side referral reward constant (never trust client)
      const REFERRAL_REWARD = 10;
      
      // Get current credits
      let credits = await storage.getUserCredits(userId);
      if (!credits) {
        // Create new credits for this user
        credits = await storage.createOrUpdateUserCredits(userId, {
          balance: 0,
          rewards: { firstLoginRewardGranted: false, lastDailyRewardDate: null },
          referralStats: { totalReferrals: 0, totalEarned: 0 },
        });
      }
      
      // Check if already processed
      if (credits.processedReferrals?.includes(referredUserId)) {
        return res.json({ success: false, message: 'Referral already processed' });
      }
      
      // Add reward and update stats (use server-side constant, not client value)
      const newBalance = credits.balance + REFERRAL_REWARD;
      const newReferralStats = {
        totalReferrals: (credits.referralStats?.totalReferrals || 0) + 1,
        totalEarned: (credits.referralStats?.totalEarned || 0) + REFERRAL_REWARD,
      };
      
      await storage.createOrUpdateUserCredits(userId, {
        balance: newBalance,
        referralStats: newReferralStats,
      });
      await storage.addProcessedReferral(userId, referredUserId);
      
      res.json({ success: true, balance: newBalance });
    } catch (err) {
      throw err;
    }
  });

  // Get credit transaction history
  app.get('/api/credits/:userId/transactions', async (req, res) => {
    try {
      const sanitizedUserId = sanitizeUserId(req.params.userId);
      if (!sanitizedUserId) {
        return res.status(400).json({ message: 'Invalid userId' });
      }
      const transactions = await storage.getCreditTransactions(sanitizedUserId);
      res.json(transactions);
    } catch (err) {
      throw err;
    }
  });

  // Server-side daily reward claim - prevents duplicate claims
  app.post('/api/credits/:userId/claim-daily', creditOperationLimiter, async (req, res) => {
    try {
      const sanitizedUserId = sanitizeUserId(req.params.userId);
      if (!sanitizedUserId) {
        return res.status(400).json({ message: 'Invalid userId' });
      }
      const userId = sanitizedUserId;

      const credits = await storage.getUserCredits(userId);
      if (!credits) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Check if already claimed today (server-side date validation)
      const today = new Date().toISOString().split('T')[0];
      if (credits.rewards?.lastDailyRewardDate === today) {
        return res.json({ success: false, message: 'Already claimed today', alreadyClaimed: true });
      }

      // Apply daily reward (5 credits)
      const DAILY_REWARD = 5;
      const newBalance = credits.balance + DAILY_REWARD;
      const newRewards = { ...credits.rewards, lastDailyRewardDate: today };

      await storage.createOrUpdateUserCredits(userId, {
        balance: newBalance,
        rewards: newRewards,
      });

      res.json({ success: true, balance: newBalance, rewardAmount: DAILY_REWARD });
    } catch (err) {
      throw err;
    }
  });

  // Server-side balance deduction with validation
  // Rate limited to prevent abuse (uses credit operation limiter)
  app.post('/api/credits/:userId/deduct', creditOperationLimiter, async (req, res) => {
    try {
      const sanitizedUserId = sanitizeUserId(req.params.userId);
      if (!sanitizedUserId) {
        return res.status(400).json({ message: 'Invalid userId' });
      }
      
      const { amount, reason } = req.body;

      // Validate amount using helper
      const deductAmount = validatePositiveInteger(amount, 100);
      if (deductAmount === null || deductAmount <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid deduction amount (1-100)' });
      }

      const credits = await storage.getUserCredits(sanitizedUserId);
      if (!credits) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Prevent negative balance
      if (credits.balance < deductAmount) {
        return res.status(400).json({ success: false, message: 'Insufficient credits', balance: credits.balance });
      }

      const newBalance = credits.balance - deductAmount;
      await storage.updateBalance(sanitizedUserId, newBalance);

      res.json({ success: true, balance: newBalance, deducted: deductAmount });
    } catch (err) {
      throw err;
    }
  });

  // DISABLED: Direct balance setting is a security risk
  // Balance should only be modified through verified channels
  app.patch('/api/credits/:userId/balance-safe', (_req, res) => {
    return res.status(403).json({ 
      success: false, 
      message: 'Direct balance modification is disabled for security. Use verified channels.' 
    });
  });

  // PayMongo: Create Checkout Session
  // Rate limited to prevent payment abuse
  app.post('/api/paymongo/create-checkout', paymentLimiter, async (req, res) => {
    try {
      const sanitizedUserId = sanitizeUserId(req.body.userId);
      const { bundleId } = req.body;
      
      if (!bundleId || !sanitizedUserId) {
        return res.status(400).json({ message: 'Invalid bundleId or userId' });
      }
      
      const userId = sanitizedUserId;
      
      // Get pack from server-side config (NEVER trust frontend values)
      const pack = getCreditPackById(bundleId as CreditPackId);
      if (!pack) {
        return res.status(400).json({ message: 'Invalid bundle ID' });
      }
      
      const baseAmountPhp = pack.price;
      const totalAmountPhp = calculateTotalWithFees(baseAmountPhp);
      const totalAmountCentavos = Math.round(totalAmountPhp * 100);

      const secretKey = process.env.PAYMONGO_SECRET_KEY;
      if (!secretKey) {
        return res.status(500).json({ message: 'Payment system not configured' });
      }
      
      // Get the current URL for success/cancel redirects
      const baseUrl = process.env.REPLIT_DOMAINS
        ? `https://${process.env.REPLIT_DOMAINS.split(',')[0]}`
        : 'http://localhost:5000';
      
      // Create PayMongo checkout session
      const checkoutData = {
        data: {
          attributes: {
            send_email_receipt: true,
            show_description: true,
            show_line_items: true,
            cancel_url: `${baseUrl}?payment=cancelled`,
            success_url: `${baseUrl}?payment=success&session_id={CHECKOUT_SESSION_ID}`,
            line_items: [
              {
                currency: 'PHP',
                amount: Math.round(baseAmountPhp * 100),
                description: `${pack.credits.toLocaleString()} credits for tattoo estimates`,
                name: `Inkulator Credits`,
                quantity: 1,
              },
              {
                currency: 'PHP',
                amount: Math.round((totalAmountPhp - baseAmountPhp) * 100),
                description: `Payment gateway fee (charged by PayMongo)`,
                name: `Processing Fee`,
                quantity: 1,
              }
            ],
            payment_method_types: [
              'card',
              'gcash',
              'paymaya',
              'grab_pay'
            ],
            description: `Inkulator Credit Pack - ${pack.credits.toLocaleString()} credits`,
            metadata: {
              userId,
              bundleId: pack.id,
              credits: pack.credits.toString(),
              baseAmountCentavos: (baseAmountPhp * 100).toString(),
              feeAmountCentavos: (totalAmountCentavos - (baseAmountPhp * 100)).toString(),
            }
          }
        }
      };
      
      const response = await fetch('https://api.paymongo.com/v1/checkout_sessions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Basic ${Buffer.from(secretKey + ':').toString('base64')}`,
        },
        body: JSON.stringify(checkoutData),
      });
      
      if (!response.ok) {
        const error = await response.json();
        console.error('PayMongo error:', error);
        return res.status(response.status).json({ message: 'Failed to create checkout session' });
      }
      
      const result = await response.json();
      const checkoutUrl = result.data.attributes.checkout_url;
      const sessionId = result.data.id;
      
      // Create pending transaction record
      await storage.createCreditTransaction({
        userId,
        creditsAdded: pack.credits,
        amountPaid: totalAmountCentavos,
        baseAmount: Math.round(baseAmountPhp * 100),
        feeAmount: totalAmountCentavos - Math.round(baseAmountPhp * 100),
        paymentProvider: 'PayMongo',
        bundleId: pack.id,
        paymongoSessionId: sessionId,
        status: 'pending',
      });
      
      res.json({ checkoutUrl, sessionId });
    } catch (err) {
      console.error('PayMongo checkout error:', err);
      throw err;
    }
  });

  // PayMongo: Verify payment and add credits
  // Rate limited to prevent abuse
  app.post('/api/paymongo/verify-payment', paymentLimiter, async (req, res) => {
    try {
      const sanitizedUserId = sanitizeUserId(req.body.userId);
      const { sessionId } = req.body;
      
      if (!sessionId || !sanitizedUserId) {
        return res.status(400).json({ message: 'Invalid sessionId or userId' });
      }
      
      const userId = sanitizedUserId;
      
      const secretKey = process.env.PAYMONGO_SECRET_KEY;
      if (!secretKey) {
        return res.status(500).json({ message: 'Payment system not configured' });
      }
      
      // Check if this session was already processed
      const existingTransaction = await storage.getCreditTransactionBySessionId(sessionId);
      if (existingTransaction && existingTransaction.status === 'completed') {
        return res.json({ 
          success: true, 
          alreadyProcessed: true,
          credits: existingTransaction.creditsAdded 
        });
      }
      
      // Verify the checkout session with PayMongo
      const response = await fetch(`https://api.paymongo.com/v1/checkout_sessions/${sessionId}`, {
        method: 'GET',
        headers: {
          'Authorization': `Basic ${Buffer.from(secretKey + ':').toString('base64')}`,
        },
      });
      
      if (!response.ok) {
        return res.status(400).json({ message: 'Failed to verify payment' });
      }
      
      const result = await response.json();
      const session = result.data;
      const metadata = session.attributes.metadata || {};
      const status = session.attributes.status;
      const payments = session.attributes.payments || [];
      
      // Check if payment was successful
      if (status !== 'active' && payments.length === 0) {
        return res.json({ success: false, message: 'Payment not completed' });
      }
      
      // Get the paid amount from the first payment
      const payment = payments[0];
      if (!payment || payment.attributes.status !== 'paid') {
        return res.json({ success: false, message: 'Payment not confirmed' });
      }
      
      const paidAmount = payment.attributes.amount;
      const paymentId = payment.id;
      
      // Get the credit pack based on metadata or base amount
      const bundleId = metadata.bundleId;
      const pack = bundleId ? getCreditPackById(bundleId as CreditPackId) : getCreditPackByPrice(paidAmount);
      
      if (!pack) {
        console.error(`Invalid payment amount or bundle: ${paidAmount} / ${bundleId}`);
        return res.status(400).json({ message: 'Invalid payment details' });
      }
      
      // Add credits to user balance
      let credits = await storage.getUserCredits(userId);
      if (!credits) {
        credits = await storage.createOrUpdateUserCredits(userId, {
          balance: pack.credits,
          rewards: { firstLoginRewardGranted: false, lastDailyRewardDate: null },
          referralStats: { totalReferrals: 0, totalEarned: 0 },
        });
      } else {
        await storage.updateBalance(userId, credits.balance + pack.credits);
      }
      
      // Update transaction record
      if (existingTransaction) {
        // Update existing pending transaction
        await storage.createCreditTransaction({
          userId,
          creditsAdded: pack.credits,
          amountPaid: paidAmount,
          baseAmount: Math.round(pack.price * 100),
          feeAmount: paidAmount - Math.round(pack.price * 100),
          paymentProvider: 'PayMongo',
          bundleId: pack.id,
          paymongoSessionId: sessionId,
          paymongoPaymentId: paymentId,
          status: 'completed',
        });
      } else {
        // Create new completed transaction
        await storage.createCreditTransaction({
          userId,
          creditsAdded: pack.credits,
          amountPaid: paidAmount,
          baseAmount: Math.round(pack.price * 100),
          feeAmount: paidAmount - Math.round(pack.price * 100),
          paymentProvider: 'PayMongo',
          bundleId: pack.id,
          paymongoSessionId: sessionId,
          paymongoPaymentId: paymentId,
          status: 'completed',
        });
      }
      
      const newBalance = (credits?.balance || 0) + pack.credits;
      res.json({ success: true, credits: pack.credits, newBalance });
    } catch (err) {
      console.error('PayMongo verify error:', err);
      throw err;
    }
  });

  // PayMongo: Webhook handler
  app.post('/api/paymongo/webhook', async (req, res) => {
    try {
      const event = req.body;
      
      // Log webhook for debugging
      console.log('PayMongo webhook received:', event?.data?.attributes?.type);
      
      if (!event?.data?.attributes) {
        return res.status(400).json({ message: 'Invalid webhook payload' });
      }
      
      const eventType = event.data.attributes.type;
      
      if (eventType === 'checkout_session.payment.paid') {
        const checkoutSession = event.data.attributes.data;
        const sessionId = checkoutSession.id;
        const metadata = checkoutSession.attributes?.metadata || {};
        const userId = metadata.userId;
        const payments = checkoutSession.attributes?.payments || [];
        
        if (!userId || payments.length === 0) {
          return res.status(200).json({ message: 'Missing data, acknowledged' });
        }
        
        // Check if already processed
        const existingTransaction = await storage.getCreditTransactionBySessionId(sessionId);
        if (existingTransaction && existingTransaction.status === 'completed') {
          return res.status(200).json({ message: 'Already processed' });
        }
        
        const payment = payments[0];
        const paidAmount = payment.attributes.amount;
        const paymentId = payment.id;
        const bundleId = metadata.bundleId;
        
        // Get pack from bundleId metadata
        const pack = bundleId ? getCreditPackById(bundleId as CreditPackId) : getCreditPackByPrice(paidAmount);
        if (!pack) {
          console.error(`Webhook: Invalid payment amount ${paidAmount} or bundle ${bundleId}`);
          return res.status(200).json({ message: 'Invalid amount, acknowledged' });
        }
        
        // Add credits to user
        let credits = await storage.getUserCredits(userId);
        if (!credits) {
          credits = await storage.createOrUpdateUserCredits(userId, {
            balance: pack.credits,
            rewards: { firstLoginRewardGranted: false, lastDailyRewardDate: null },
            referralStats: { totalReferrals: 0, totalEarned: 0 },
          });
        } else {
          await storage.updateBalance(userId, credits.balance + pack.credits);
        }
        
        // Record transaction
        await storage.createCreditTransaction({
          userId,
          creditsAdded: pack.credits,
          amountPaid: paidAmount,
          baseAmount: Math.round(pack.price * 100),
          feeAmount: paidAmount - Math.round(pack.price * 100),
          paymentProvider: 'PayMongo',
          bundleId: pack.id,
          paymongoSessionId: sessionId,
          paymongoPaymentId: paymentId,
          status: 'completed',
        });
        
        console.log(`Webhook: Added ${pack.credits} credits to user ${userId}`);
      }
      
      // Always return 200 to acknowledge receipt
      res.status(200).json({ success: true });
    } catch (err) {
      console.error('PayMongo webhook error:', err);
      // Still return 200 to prevent retries
      res.status(200).json({ error: 'Processing error' });
    }
  });

  return httpServer;
}
