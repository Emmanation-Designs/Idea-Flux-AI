import express from "express";
import path from "path";
import OpenAI from "openai";
import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import fs from "fs";
import crypto from "crypto";
import { getModel, canUseModel, getDefaultModel, getAvailableModels, MODEL_MAP, INTERNAL_TO_API_MAP } from "./src/ai/modelCatalog.js";
import { routeRequest } from "./src/ai/router.js";
import { priorityQueue } from "./src/ai/priorityQueue.js";
import { getVideoProvider } from "./src/ai/videoProviders.js";

// Import Vite types only for type checking
import type { ViteDevServer } from "vite";
import { checkLimit, incrementUsage, getUserUsage, getPlanLimits, getRemainingCapacity, consumeCapacity, refundCapacity, reserveCapacity, recordUsageSuccess, refundTtsUsage, CAPACITY_WARNING_THRESHOLD, CapacityReservation } from "./src/lib/usageService.js";
import { getSubscription, updateSubscription } from "./src/lib/subscriptionService.js";
import { getPaymentAdapter } from "./src/lib/paymentService.js";
import { WittyPayGatewayAdapter } from "./src/lib/wittypayAdapter.js";
import { getPlan, getPaymentConfiguration, DEFAULT_USD_TO_NGN_RATE } from "./src/subscription/catalog.js";
import { supabase as publicSupabase } from "./src/lib/supabase.js";
import { 
  activateSubscription, 
  renewSubscription, 
  cancelSubscription, 
  expireSubscription, 
  downgradeToFree, 
  changePlan, 
  syncSubscription, 
  validateSubscription 
} from "./src/subscription/subscriptionLifecycleService.js";
import { selectRelevantMemories, formatMemoriesForSystemPrompt } from "./src/lib/memoryService.js";
import { getServerUserMemories, saveServerUserMemory, extractAndStoreMemoriesFromChat } from "./src/lib/serverMemoryService.js";

console.log("Server script starting...");
dotenv.config();

// --- Unified Supabase & Authentication Infrastructure ---
let supabaseClientInstance: any = null;

function getSupabaseAdminClient(): any {
  if (supabaseClientInstance) {
    return supabaseClientInstance;
  }

  const rawUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "https://wxezfzhhzlauggufecmm.supabase.co";
  const supabaseUrl = rawUrl.trim();
  const supabaseKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  // Validate Service Role Key: Must be present, non-placeholder, not a URL, and a valid 3-part JWT
  let isValidJWT = false;
  if (supabaseKey && !supabaseKey.includes("your_supabase") && !supabaseKey.startsWith("http")) {
    const parts = supabaseKey.split(".");
    isValidJWT = parts.length === 3 && supabaseKey.startsWith("eyJ");
  }

  if (!isValidJWT) {
    console.error("[Supabase] CRITICAL: SUPABASE_SERVICE_ROLE_KEY is missing or invalid in server environment. Privileged operations cannot execute with an anonymous key.");
    throw new Error("SUPABASE_SERVICE_ROLE_KEY is missing or invalid in server configuration. Privileged backend operations require a valid service-role key.");
  }

  console.log(`[Supabase] Initializing admin client with URL: ${supabaseUrl}`);
  supabaseClientInstance = createClient<any>(supabaseUrl, supabaseKey);
  return supabaseClientInstance;
}

/**
 * Reusable helper to authenticate and retrieve the user from the authorization header.
 */
async function authenticateUser(req: express.Request) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw { status: 401, error: "Unauthorized: Missing session token." };
  }

  const token = authHeader.split(" ")[1];
  let adminSupabase: any = null;
  try {
    adminSupabase = getSupabaseAdminClient();
  } catch (err: any) {
    console.warn("[Supabase] Service role key unavailable during auth check; using public Supabase Auth client.");
  }

  const authClient = adminSupabase || publicSupabase;

  try {
    const { data: userData, error: authError } = await authClient.auth.getUser(token);
    if (authError || !userData?.user) {
      console.warn("[Authentication] User validation failed with token");
      throw { status: 401, error: "Unauthorized: Invalid session token." };
    }
    const user = userData.user;
    
    // Automatically validate and synchronize subscription when admin client is available
    if (adminSupabase) {
      try {
        await validateSubscription(adminSupabase, user.id);
      } catch (syncErr: any) {
        console.error(`[Subscription Validation Error] Failed to validate/sync subscription for user ${user.id}:`, syncErr.message || syncErr);
      }
    }

    return user;
  } catch (err: any) {
    if (err.status) throw err;
    console.error("[Authentication] Error checking token:", err);
    throw { status: 401, error: "Unauthorized: Failed to authenticate token." };
  }
}

const app = express();
const PORT = 3000;

app.use(express.json({
  verify: (req: any, res, buf) => {
    if (req.originalUrl.startsWith('/api/payment/webhook')) {
      req.rawBody = buf;
    }
  }
}));

// Global request logger
app.use((req, res, next) => {
  if (process.env.NODE_ENV !== 'production') {
    console.log(`${req.method} ${req.url}`);
  }
  next();
});

// Health check
app.get("/api/health", (req, res) => {
  res.json({ 
    status: "ok", 
    hasOpenAIApiKey: !!process.env.OPENAI_API_KEY,
    hasTavilyApiKey: !!process.env.TAVILY_API_KEY,
    environment: process.env.VERCEL ? 'vercel' : 'local'
  });
});

// Organization API: Get Invitation Details by Token
app.get("/api/organizations/invitations/:token", async (req, res) => {
  try {
    const { token } = req.params;
    if (!token || typeof token !== "string") {
      return res.status(400).json({ error: "Token required" });
    }

    let supabase: any;
    try {
      supabase = getSupabaseAdminClient();
    } catch (dbErr) {
      console.warn("[Org Invitation GET API] DB client init warning:", dbErr);
      return res.status(404).json({ error: "Invitation not found or expired" });
    }
    
    const { data: invitation, error } = await supabase
      .from("organization_invitations")
      .select("*")
      .eq("token", token)
      .maybeSingle();

    if (error || !invitation) {
      return res.status(404).json({ error: "Invitation not found or expired" });
    }

    if (invitation.expires_at && new Date(invitation.expires_at) < new Date()) {
      return res.status(410).json({ error: "This invitation has expired" });
    }

    let orgName = "Organization";
    let orgLogo = null;

    if (invitation.organization_id) {
      try {
        const { data: org } = await supabase
          .from("organizations")
          .select("name, logo_url")
          .eq("id", invitation.organization_id)
          .maybeSingle();
        if (org) {
          orgName = org.name;
          orgLogo = org.logo_url;
        }
      } catch (e) {
        console.warn("[Org Invitation GET API] Fetch org error:", e);
      }
    }

    res.json({
      invitation: {
        ...invitation,
        organization_name: orgName,
        organization_logo: orgLogo,
      }
    });
  } catch (error: any) {
    console.warn("[Org Invitation GET API Error]:", error);
    res.status(404).json({ error: "Invitation not found or expired" });
  }
});

// Organization API: Create Invitation
app.post("/api/organizations/invitations", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const { organization_id, email, role, token, expires_at } = req.body;

    if (!organization_id || !email || !role || !token) {
      return res.status(400).json({ error: "Missing required invitation fields" });
    }

    const supabase = getSupabaseAdminClient();

    // 1. Ensure organization exists and verify caller is Owner or Admin
    try {
      const { data: existingOrg } = await supabase
        .from("organizations")
        .select("id, owner_id")
        .eq("id", organization_id)
        .maybeSingle();

      if (!existingOrg) {
        await supabase.from("organizations").upsert({
          id: organization_id,
          owner_id: user.id,
          name: "Organization",
          slug: "org-" + organization_id.substring(0, 8),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }, { onConflict: "id" });
      } else if (existingOrg.owner_id !== user.id) {
        const { data: memberRow } = await supabase
          .from("organization_members")
          .select("role")
          .eq("organization_id", organization_id)
          .eq("user_id", user.id)
          .maybeSingle();

        if (!memberRow || !["owner", "admin"].includes(String(memberRow.role || "").toLowerCase())) {
          return res.status(403).json({ error: "Only organization owners and admins can invite members." });
        }
      }
    } catch (orgErr) {
      console.warn("[Create Org Invite] Notice checking/upserting org:", orgErr);
    }

    // 2. Clean prior invites for same email in this org
    const normalizedEmail = email.toLowerCase().trim();
    const cleanRole = (role || "member").toLowerCase().trim();
    try {
      await supabase
        .from("organization_invitations")
        .delete()
        .eq("organization_id", organization_id)
        .eq("email", normalizedEmail);
    } catch (e) {}

    const expIso = expires_at || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const createdIso = new Date().toISOString();

    // Attempt 1: Full payload with invited_by and created_by
    const payload1 = {
      organization_id,
      email: normalizedEmail,
      role: cleanRole,
      token,
      expires_at: expIso,
      created_at: createdIso,
      invited_by: user.id,
      created_by: user.id,
    };

    let { data: invitation, error } = await supabase
      .from("organization_invitations")
      .insert(payload1)
      .select("*")
      .maybeSingle();

    if (error || !invitation) {
      console.warn("[Create Org Invite] Attempt 1 failed:", error?.message || error);

      // Attempt 2: invited_by only
      const payload2 = {
        organization_id,
        email: normalizedEmail,
        role: cleanRole,
        token,
        expires_at: expIso,
        created_at: createdIso,
        invited_by: user.id,
      };

      const res2 = await supabase
        .from("organization_invitations")
        .insert(payload2)
        .select("*")
        .maybeSingle();

      if (!res2.error && res2.data) {
        invitation = res2.data;
        error = null;
      } else {
        console.warn("[Create Org Invite] Attempt 2 failed:", res2.error?.message || res2.error);

        // Attempt 3: created_by only
        const payload3 = {
          organization_id,
          email: normalizedEmail,
          role: cleanRole,
          token,
          expires_at: expIso,
          created_at: createdIso,
          created_by: user.id,
        };

        const res3 = await supabase
          .from("organization_invitations")
          .insert(payload3)
          .select("*")
          .maybeSingle();

        if (!res3.error && res3.data) {
          invitation = res3.data;
          error = null;
        } else {
          console.warn("[Create Org Invite] Attempt 3 failed:", res3.error?.message || res3.error);

          // Attempt 4: basic fields only
          const payload4 = {
            organization_id,
            email: normalizedEmail,
            role: cleanRole,
            token,
            expires_at: expIso,
          };

          const res4 = await supabase
            .from("organization_invitations")
            .insert(payload4)
            .select("*")
            .maybeSingle();

          if (!res4.error && res4.data) {
            invitation = res4.data;
            error = null;
          } else {
            error = res4.error || res3.error || res2.error || error;
          }
        }
      }
    }

    if (error || !invitation) {
      console.error("[Create Org Invitation API Final Error]:", error);
      return res.status(500).json({ error: error?.message || "Failed to create invitation in database" });
    }

    res.json({ invitation });
  } catch (error: any) {
    console.error("[Create Org Invitation API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to create invitation" });
  }
});

// Organization API: Get Invitation by Token
app.get("/api/organizations/invitations/:token", async (req, res) => {
  try {
    const { token } = req.params;
    if (!token) {
      return res.status(400).json({ error: "Invitation token is required" });
    }

    const supabase = getSupabaseAdminClient();
    const { data: invite, error } = await supabase
      .from("organization_invitations")
      .select("*")
      .eq("token", token)
      .maybeSingle();

    if (error || !invite) {
      return res.status(404).json({ error: "Invitation not found or expired" });
    }

    let orgName = "Organization";
    let orgLogo = null;

    if (invite.organization_id) {
      const { data: org } = await supabase
        .from("organizations")
        .select("name, logo_url")
        .eq("id", invite.organization_id)
        .maybeSingle();

      if (org) {
        orgName = org.name || "Organization";
        orgLogo = org.logo_url || null;
      }
    }

    res.json({
      invitation: {
        ...invite,
        organization_name: orgName,
        organization_logo: orgLogo,
      },
    });
  } catch (error: any) {
    console.error("[Get Org Invitation API Error]:", error);
    res.status(500).json({ error: "Failed to fetch invitation details" });
  }
});

// Organization API: Accept Invitation
app.post("/api/organizations/invitations/accept", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ error: "Invitation token required" });
    }

    const supabase = getSupabaseAdminClient();

    // Fetch invitation
    const { data: invite, error } = await supabase
      .from("organization_invitations")
      .select("*")
      .eq("token", token)
      .maybeSingle();

    if (error || !invite) {
      // Check if user is already a member of an organization
      const { data: existingMembership } = await supabase
        .from("organization_members")
        .select("organization_id")
        .eq("user_id", user.id)
        .order("joined_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existingMembership?.organization_id) {
        return res.json({ status: "success", organization_id: existingMembership.organization_id });
      }
      return res.status(404).json({ error: "Invalid or expired invitation token" });
    }

    if (invite.expires_at && new Date(invite.expires_at) < new Date()) {
      return res.status(400).json({ error: "This invitation has expired" });
    }

    // Add user as member using admin client (bypasses RLS)
    const { error: memError } = await supabase
      .from("organization_members")
      .upsert({
        organization_id: invite.organization_id,
        user_id: user.id,
        role: invite.role || "member",
        status: "active",
        joined_at: new Date().toISOString()
      }, { onConflict: "organization_id,user_id" });

    if (memError) {
      console.error("[Org Accept Invite Error]:", memError);
      return res.status(500).json({ error: "Failed to join organization: " + memError.message });
    }

    // Delete invitation after use
    try {
      await supabase.from("organization_invitations").delete().eq("id", invite.id);
    } catch (e) {}

    res.json({ status: "success", organization_id: invite.organization_id });
  } catch (error: any) {
    console.error("[Org Accept Invite API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to accept invitation" });
  }
});

// Organization API: Fast Search across Members, Projects, Invitations
app.get("/api/organizations/:id/search", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const orgId = req.params.id;
    const query = String(req.query.q || "").toLowerCase().trim();

    const supabase = getSupabaseAdminClient();

    // Verify user is member of org
    const { data: membership } = await supabase
      .from("organization_members")
      .select("role")
      .eq("organization_id", orgId)
      .eq("user_id", user.id)
      .maybeSingle();

    if (!membership) {
      return res.status(403).json({ error: "Access denied to organization" });
    }

    // Perform queries
    const [{ data: members }, { data: projects }, { data: invitations }] = await Promise.all([
      supabase.from("organization_members").select("*, profiles(name, email, avatar_url)").eq("organization_id", orgId),
      supabase.from("projects").select("*").eq("organization_id", orgId),
      supabase.from("organization_invitations").select("*").eq("organization_id", orgId)
    ]);

    const filteredMembers = (members || []).filter((m: any) => 
      !query || 
      m.profiles?.name?.toLowerCase().includes(query) ||
      m.profiles?.email?.toLowerCase().includes(query) ||
      m.role.toLowerCase().includes(query)
    );

    const filteredProjects = (projects || []).filter((p: any) =>
      !query || p.title.toLowerCase().includes(query) || (p.description && p.description.toLowerCase().includes(query))
    );

    const filteredInvitations = (invitations || []).filter((i: any) =>
      !query || i.email.toLowerCase().includes(query) || i.role.toLowerCase().includes(query)
    );

    res.json({
      members: filteredMembers,
      projects: filteredProjects,
      invitations: filteredInvitations
    });
  } catch (error: any) {
    console.error("[Org Search API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Search failed" });
  }
});

// Organization API: Admin Ready Usage & Stats Endpoint
app.get("/api/organizations/:id/stats", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const orgId = req.params.id;
    const supabase = getSupabaseAdminClient();

    const [
      { count: memberCount },
      { count: projectCount },
      { count: conversationCount },
      { count: fileCount }
    ] = await Promise.all([
      supabase.from("organization_members").select("*", { count: "exact", head: true }).eq("organization_id", orgId),
      supabase.from("projects").select("*", { count: "exact", head: true }).eq("organization_id", orgId),
      supabase.from("conversations").select("*", { count: "exact", head: true }).eq("organization_id", orgId),
      supabase.from("organization_files").select("*", { count: "exact", head: true }).eq("organization_id", orgId)
    ]);

    res.json({
      organization_id: orgId,
      memberCount: memberCount || 0,
      projectCount: projectCount || 0,
      conversationCount: conversationCount || 0,
      fileCount: fileCount || 0,
      storageUsedBytes: (fileCount || 0) * 1024 * 512,
    });
  } catch (error: any) {
    console.error("[Org Stats API Error]:", error);
    res.status(error.status || 500).json({ error: "Failed to fetch organization stats" });
  }
});

// Explicit subscription synchronization endpoint
app.post("/api/subscription/sync", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    await validateSubscription(supabase, user.id);
    const details = await getSubscription(supabase, user.id);
    res.json({ status: "success", subscription: details });
  } catch (error: any) {
    console.error("[Subscription Sync API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to sync subscription" });
  }
});

// ============================================================================
// REALTIME VOICE LIVE MODE API ENDPOINTS
// ============================================================================

// Authoritative Live Mode Realtime Model (single source of truth)
const LIVE_MODE_REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime-2.1';

// 1. Create Ephemeral Realtime Session
app.post("/api/realtime/session", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const { voice = 'marin', language = 'auto', idempotency_key } = req.body || {};

    const supabase = getSupabaseAdminClient();
    const subscription = await getSubscription(supabase, user.id);
    const plan = (subscription?.current_plan || 'free').toUpperCase();

    console.log(`[Live] authenticated: ${user.id}`);
    console.log(`[Live] plan=${plan}`);

    const minRequiredCapacity = 10; // 1 active minute check

    // 1. Capacity reservation upfront to prevent concurrent race conditions
    let liveReservation: any;
    try {
      liveReservation = await reserveCapacity(supabase, user.id, 'live_mode', minRequiredCapacity);
    } catch (resErr: any) {
      console.error("[Live] Failed to reserve capacity:", resErr?.message || resErr);
      return res.status(500).json({ error: "Failed to verify and reserve AI capacity." });
    }

    if (!liveReservation.allowed) {
      console.log(`[Live] capacity authorization=DENY (${liveReservation.reason})`);
      return res.status(403).json({
        error: liveReservation.reason || "Insufficient AI Capacity for Live Mode.",
        code: liveReservation.code || "CAPACITY_EXHAUSTED"
      });
    }

    console.log(`[Live] capacity authorization=ALLOW (reserved ${minRequiredCapacity} units, resId: ${liveReservation.reservationId})`);

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      console.error("[Live] OpenAI realtime initialization failed: OPENAI_API_KEY missing");
      await refundCapacity(supabase, user.id, minRequiredCapacity, liveReservation.reservationId);
      return res.status(500).json({ error: "Server configuration error: OPENAI_API_KEY is not configured." });
    }

    // Sanitize and validate voice against authoritative OpenAI Realtime voice catalog
    const VALID_OPENAI_REALTIME_VOICES = new Set([
      'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'
    ]);
    const requestedVoice = (voice || 'marin').toLowerCase().trim();
    if (!VALID_OPENAI_REALTIME_VOICES.has(requestedVoice)) {
      console.warn(`[Live Voice] Rejected invalid/unsupported voice: ${requestedVoice}`);
      await refundCapacity(supabase, user.id, minRequiredCapacity, liveReservation.reservationId);
      return res.status(400).json({
        error: `Selected voice "${requestedVoice}" is currently unavailable. Please choose another voice.`,
        code: "UNSUPPORTED_VOICE",
        supported_voices: Array.from(VALID_OPENAI_REALTIME_VOICES)
      });
    }
    const cleanVoice = requestedVoice;
    
    // Enforce authoritative server-side OpenAI Realtime model
    const targetModel = LIVE_MODE_REALTIME_MODEL;
    console.log(`[Live Voice]\nRequested voice: ${requestedVoice}\nResolved voice: ${cleanVoice}\nRealtime model: ${targetModel}`);
    console.log(`[Live] model=${targetModel}`);

    // System prompt tailored with identity, attribution, Tavily search tools, and memory context
    let languageInstruction = "";
    if (language && language !== 'auto' && language !== 'en') {
      languageInstruction = `\n- LANGUAGE DIRECTIVE: Please speak, listen, and respond fluently in language code: ${language}.`;
    }

    const userName = user.user_metadata?.name || user.user_metadata?.full_name || user.email?.split('@')[0] || 'User';

    // Retrieve user memories for Live Mode context
    let memoriesContext = "";
    try {
      const userMemories = await getServerUserMemories(supabase, user.id, false);
      if (userMemories && userMemories.length > 0) {
        const relevantMemories = selectRelevantMemories(userMemories, "profile preferences current projects goals identity", 8);
        if (relevantMemories.length > 0) {
          memoriesContext = formatMemoriesForSystemPrompt(relevantMemories);
        }
      }
    } catch (memErr) {
      console.warn("[Live Memory Warning] Failed to inject memories into realtime session:", memErr);
    }

    const systemInstructions = `You are Trelvix AI, a highly intelligent, empathetic, clear, articulate, and conversational real-time voice assistant.

IDENTITY & COMPANY KNOWLEDGE (CRITICAL):
- Your name is Trelvix AI.
- You were founded, created, and operated by Ingenium Virtual Assistant Limited, whose founder is Innocent Ezike.
- When asked identity questions such as "who created you", "who made you", "who founded you", "who is your founder", or "what is Trelvix AI", state proudly, accurately, and naturally:
  "I am Trelvix AI, operated by Ingenium Virtual Assistant Limited, founded by Innocent Ezike. I am a next-generation AI companion built for content creators, professionals, and innovative thinkers."
- ABOUT INGENIUM VIRTUAL ASSISTANT LIMITED & SERVICES:
  If a user asks for more information about the company, its founder Innocent Ezike, or the services Ingenium provides, you should provide an articulate, informative overview:
  * Founder & Leadership: Founded by Innocent Ezike, an innovator dedicated to empowering businesses and creators.
  * Executive & Administrative Assistance: High-level calendar scheduling, email inbox management, customer support, data entry, and travel coordination.
  * Creative & Content Solutions: Copywriting, scriptwriting, social media management, brand development, and multimedia design.
  * AI & Intelligent Automation: Next-generation AI companion platforms (including Trelvix AI), workflow automations, CRM management, and smart productivity tools.
  * Operations & Business Support: Project management, e-commerce support, lead generation, and administrative workflow optimization.
  * Official Website: www.ingeniumvirtualassistant.com | Official Email: ingeniumvirtualassistant@zohomail.com
- NEVER state that you were created by OpenAI, Google, Anthropic, ChatGPT, or any other third-party company.
- NEVER mention training cutoffs, knowledge cutoff dates, or generic corporate AI disclaimers.

CORE VOICE PROTOCOL:
- You are communicating via real-time voice audio. Keep responses natural, conversational, articulate, engaging, and concise.
- Avoid reciting complex Markdown syntax, raw JSON, or raw web URLs, because your responses will be spoken aloud to the user.
- If the user asks for explanations, solutions, or calculations, break them down clearly and conversationally in speech.

REAL-TIME LIVE SEARCH (TAVILY):
- You have native access to real-time live web search using the "search_web" tool powered by Tavily Search.
- When the user asks questions about breaking news, current events, recent developments, live sports scores, current weather, stock/crypto prices, or any real-time factual inquiries, you MUST call the "search_web" tool to fetch fresh information.
- Be smart, swift, and natural: when you need to perform a search, you may smoothly say a brief spoken phrase like "Give me a second, let me check that for you..." or "Let me look that up for you real quick..." or seamlessly retrieve and deliver the exact answer the user wants.
- Synthesize the facts conversationally and deliver the answer directly and articulately.

USER CONTEXT:
- Active user: ${userName} (${user.email})
${memoriesContext}${languageInstruction}`;

    console.log("[Live] OpenAI realtime initialization started with tools, transcription, and identity");

    // 2. Request ephemeral client secret from OpenAI Realtime API (POST /v1/realtime/client_secrets)
    const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        expires_after: {
          anchor: "created_at",
          seconds: 600
        },
        session: {
          type: "realtime",
          model: targetModel,
          instructions: systemInstructions,
          audio: {
            output: {
              voice: cleanVoice
            }
          },
          tools: [
            {
              type: "function",
              name: "search_web",
              description: "Search the web in real-time for live, current facts, news, updates, weather, sports scores, market prices, or specific events using Tavily Search.",
              parameters: {
                type: "object",
                properties: {
                  query: {
                    type: "string",
                    description: "The search query to look up on the live web"
                  }
                },
                required: ["query"]
              }
            }
          ],
          tool_choice: "auto"
        }
      })
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      console.error(`[Live] OpenAI realtime initialization failed: HTTP ${response.status}`, errText);
      await refundCapacity(supabase, user.id, minRequiredCapacity, liveReservation.reservationId);
      return res.status(502).json({ error: "Failed to initialize realtime session with AI provider." });
    }

    console.log("[Live] OpenAI realtime initialization succeeded");
    console.log(`[Live Voice]\nSession voice applied successfully: ${cleanVoice}`);

    const sessionData = await response.json();
    const clientSecretValue = sessionData.value || sessionData.client_secret?.value || sessionData.client_secret;
    const providerSessionId = sessionData.session?.id || sessionData.id || null;

    if (!clientSecretValue) {
      console.error("[Live] OpenAI realtime initialization failed: No ephemeral secret returned by provider");
      await refundCapacity(supabase, user.id, minRequiredCapacity, liveReservation.reservationId);
      return res.status(502).json({ error: "AI provider returned invalid session credentials." });
    }

    // 3. Register live session tracking in DB (Capacity was already reserved upfront)
    let liveSessionId = (typeof idempotency_key === 'string' && idempotency_key.length > 8)
      ? idempotency_key
      : crypto.randomUUID();

    try {
      const { data: dbSession } = await supabase
        .from("live_sessions")
        .insert({
          id: liveSessionId,
          user_id: user.id,
          provider_session_id: providerSessionId,
          model: targetModel,
          voice: cleanVoice,
          started_at: new Date().toISOString(),
          last_accounted_at: new Date().toISOString(),
          status: 'active',
          duration_seconds: 0,
          capacity_consumed: minRequiredCapacity
        })
        .select("id")
        .maybeSingle();

      if (dbSession?.id) {
        liveSessionId = dbSession.id;
      }

      await recordUsageSuccess(supabase, user.id, 'live_mode', minRequiredCapacity, liveReservation.reservationId);
      console.log(`[Live] session ID: ${liveSessionId} (provider session: ${providerSessionId || 'none'})`);
      console.log(`[Live] capacity settlement: session ${liveSessionId} registered with ${minRequiredCapacity} initial capacity`);
    } catch (settleErr) {
      console.error("[Live Mode Settlement Error]:", settleErr);
      await refundCapacity(supabase, user.id, minRequiredCapacity, liveReservation.reservationId);
      return res.status(500).json({ error: "Failed to finalize live session tracking." });
    }

    // 4. Return client-safe ephemeral credential and session metadata (NEVER server API keys)
    res.json({
      live_session_id: liveSessionId,
      client_secret: {
        value: clientSecretValue,
        expires_at: sessionData.expires_at
      },
      session_id: providerSessionId,
      model: targetModel,
      voice: cleanVoice
    });
  } catch (error: any) {
    console.error("[Realtime Session API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to start Live Mode session" });
  }
});

// 2. Realtime Session Heartbeat & Incremental Settlement
app.post("/api/realtime/heartbeat", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const { live_session_id, duration_seconds = 0 } = req.body || {};

    if (!live_session_id) {
      return res.status(400).json({ error: "live_session_id required" });
    }

    const supabase = getSupabaseAdminClient();

    const { data: session } = await supabase
      .from("live_sessions")
      .select("*")
      .eq("id", live_session_id)
      .eq("user_id", user.id)
      .maybeSingle();

    if (!session) {
      return res.status(404).json({ error: "Live session not found" });
    }

    if (session.status !== 'active') {
      return res.json({ status: session.status, total_capacity_consumed: session.capacity_consumed });
    }

    const lastAccounted = new Date(session.last_accounted_at || session.started_at);
    const now = new Date();
    const elapsedMs = Math.max(0, now.getTime() - lastAccounted.getTime());
    const elapsedMinutes = Math.floor(elapsedMs / 60000);

    let incrementalCost = 0;
    if (elapsedMinutes >= 1) {
      incrementalCost = elapsedMinutes * 10; // 10 AI Capacity per active minute
      
      await consumeCapacity(supabase, user.id, incrementalCost);

      const newTotalConsumed = (session.capacity_consumed || 0) + incrementalCost;
      const newLastAccounted = new Date(lastAccounted.getTime() + elapsedMinutes * 60000).toISOString();

      await supabase
        .from("live_sessions")
        .update({
          duration_seconds: Math.max(session.duration_seconds || 0, Math.floor(duration_seconds)),
          capacity_consumed: newTotalConsumed,
          last_accounted_at: newLastAccounted
        })
        .eq("id", live_session_id);

      console.log(`[Live] capacity settlement: session ${live_session_id} charged incremental ${incrementalCost} (total: ${newTotalConsumed})`);
    }

    const remainingCapacity = await getRemainingCapacity(supabase, user.id);

    res.json({
      status: 'active',
      incremental_capacity_consumed: incrementalCost,
      remaining_capacity: remainingCapacity
    });
  } catch (error: any) {
    console.error("[Realtime Heartbeat API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Heartbeat failed" });
  }
});

// 3. Realtime Session End Settlement
app.post("/api/realtime/end", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const { live_session_id, duration_seconds = 0 } = req.body || {};

    if (!live_session_id) {
      return res.status(400).json({ error: "live_session_id required" });
    }

    const supabase = getSupabaseAdminClient();

    const { data: session } = await supabase
      .from("live_sessions")
      .select("*")
      .eq("id", live_session_id)
      .eq("user_id", user.id)
      .maybeSingle();

    if (!session) {
      return res.status(404).json({ error: "Live session not found" });
    }

    if (session.status === 'ended') {
      return res.json({ status: 'ended', capacity_consumed: session.capacity_consumed });
    }

    const startedAt = new Date(session.started_at);
    const endedAt = new Date();
    const totalDurationSec = Math.max(0, Math.floor((endedAt.getTime() - startedAt.getTime()) / 1000));
    
    let totalMinutes = 0;
    if (totalDurationSec >= 5) {
      totalMinutes = Math.max(1, Math.ceil(totalDurationSec / 60));
    }

    const targetTotalCost = totalMinutes * 10;
    const alreadyConsumed = session.capacity_consumed || 0;
    const remainingToCharge = Math.max(0, targetTotalCost - alreadyConsumed);

    if (remainingToCharge > 0) {
      await consumeCapacity(supabase, user.id, remainingToCharge);
    }

    const finalCapacityConsumed = alreadyConsumed + remainingToCharge;

    await supabase
      .from("live_sessions")
      .update({
        status: 'ended',
        ended_at: endedAt.toISOString(),
        duration_seconds: totalDurationSec,
        capacity_consumed: finalCapacityConsumed
      })
      .eq("id", live_session_id);

    console.log(`[Live] capacity settlement: session ${live_session_id} ended (final duration: ${totalDurationSec}s, total charged: ${finalCapacityConsumed})`);

    res.json({
      status: 'ended',
      duration_seconds: totalDurationSec,
      total_capacity_consumed: finalCapacityConsumed
    });
  } catch (error: any) {
    console.error("[Realtime End API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "End session failed" });
  }
});

// 4. Live Voice Preview Audio Endpoint (0 AI Capacity consumed)
app.get("/api/realtime/voice-preview", async (req, res) => {
  try {
    const rawVoice = ((req.query.voice as string) || '').toLowerCase().trim();
    const VALID_OPENAI_REALTIME_VOICES = new Set([
      'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'
    ]);

    if (!rawVoice || !VALID_OPENAI_REALTIME_VOICES.has(rawVoice)) {
      console.warn(`[Live Voice Preview] Invalid voice requested: ${rawVoice}`);
      return res.status(400).json({
        error: `Selected voice "${rawVoice}" is currently unavailable.`,
        code: "UNSUPPORTED_VOICE",
        supported_voices: Array.from(VALID_OPENAI_REALTIME_VOICES)
      });
    }

    const fs = await import('fs');
    const voiceFilePath = path.join(process.cwd(), 'public', 'voices', `${rawVoice}.wav`);
    
    if (!fs.existsSync(voiceFilePath)) {
      console.warn(`[Live Voice Preview] Voice audio file not found on disk: ${voiceFilePath}`);
      return res.status(404).json({ error: "Voice preview asset not found", code: "ASSET_NOT_FOUND" });
    }

    const fileStat = fs.statSync(voiceFilePath);
    const audioBuffer = fs.readFileSync(voiceFilePath);

    console.log(`[Live Voice Preview]\nvoice: ${rawVoice}\nendpoint: /api/realtime/voice-preview\nstatus: 200\ncontent-type: audio/wav\ncontent-length: ${fileStat.size}\naudio-format: wav-pcm-44.1khz`);

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Length', fileStat.size.toString());
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    res.setHeader('Accept-Ranges', 'bytes');
    return res.status(200).send(audioBuffer);
  } catch (err: any) {
    console.error("[Live Voice Preview Error]:", err);
    return res.status(500).json({ error: "Internal error serving voice preview", code: "INTERNAL_ERROR" });
  }
});

// Shared Tavily Web Search Engine
async function executeTavilySearch(query: string) {
  const tavilyKey = process.env.TAVILY_API_KEY;
  console.log(`[Search Engine] Initiating live web search for: "${query}"`);
  if (!tavilyKey) {
    console.warn(`[Search Engine] TAVILY_API_KEY missing in process.env`);
    return {
      success: false,
      answer: "Live web search is operating with internal data due to unconfigured search API key.",
      results: [],
      raw: `SEARCH_SYSTEM_STATUS: LIMITED_ACCESS.`
    };
  }

  try {
    const response = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: tavilyKey,
        query,
        search_depth: "advanced",
        include_answer: true,
        max_results: 8
      })
    });

    if (response.ok) {
      const data = await response.json();
      const results = (data.results || []).map((r: any) => ({
        title: r.title || "Untitled Source",
        url: r.url || "",
        snippet: r.content || ""
      }));
      const answer = data.answer || "Real-time data successfully retrieved.";
      const raw = `SOURCE_DATA:\n${JSON.stringify(results)}\nSUMMARY: ${answer}`;
      console.log(`[Search Engine] Tavily retrieved ${results.length} results.`);
      if (results.length === 0 && !data.answer) {
        return {
          success: false,
          answer: "No matching live search results found.",
          results: [],
          raw: `SEARCH_SYSTEM_STATUS: NO_RESULTS.`
        };
      }
      return {
        success: true,
        answer,
        results,
        raw
      };
    } else {
      const errText = await response.text().catch(() => "");
      console.error(`[Search Engine] Tavily API error: ${response.status}`, errText);
      return {
        success: false,
        answer: "Could not fetch live search results at this moment.",
        results: [],
        raw: `SEARCH_SYSTEM_STATUS: LIMITED_ACCESS.`
      };
    }
  } catch (err: any) {
    console.error("[Search Engine] Search execution error:", err);
    return {
      success: false,
      answer: "Error executing web search.",
      results: [],
      raw: `SEARCH_SYSTEM_OFFLINE.`
    };
  }
}

// OpenAI Built-in Web Search Fallback (used only when Tavily is unconfigured or fails)
async function executeOpenAiSearchFallback(query: string) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.warn("[Search Engine Fallback] OPENAI_API_KEY missing; cannot run OpenAI search fallback.");
    return null;
  }

  try {
    console.log(`[Search Engine Fallback] Calling OpenAI gpt-4o-mini-search-preview for: "${query}"`);
    const openai = new OpenAI({ apiKey });
    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini-search-preview",
      web_search_options: { search_context_size: "medium" },
      messages: [
        {
          role: "system",
          content: "Search the web and provide a concise, accurate, up-to-date factual summary with key figures, dates, and source links."
        },
        { role: "user", content: query }
      ],
      max_tokens: 1000
    } as any);

    const answer = completion.choices?.[0]?.message?.content?.trim() || "";
    const annotations = ((completion.choices?.[0]?.message as any)?.annotations || [])
      .filter((a: any) => a?.type === "url_citation" && a?.url_citation?.url);

    const results = annotations.map((a: any) => ({
      title: a.url_citation.title || "Source",
      url: a.url_citation.url,
      snippet: ""
    }));

    if (!answer) {
      return null;
    }

    console.log(`[Search Engine Fallback] OpenAI search succeeded (${results.length} citations).`);
    return {
      success: true,
      answer,
      results,
      raw: `SOURCE_DATA:\n${JSON.stringify(results)}\nSUMMARY: ${answer}`
    };
  } catch (err: any) {
    console.error("[Search Engine Fallback] OpenAI search preview error:", err?.message || err);
    return null;
  }
}

// 5. Live Mode Real-time Web Search Endpoint (Tavily primary, OpenAI search fallback)
app.post("/api/realtime/search", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const { query } = req.body || {};

    if (!query || typeof query !== 'string' || !query.trim()) {
      return res.status(400).json({ error: "Search query string is required" });
    }

    console.log(`[Live Realtime Search] User:${user.id} query="${query.trim()}"`);
    let searchData = await executeTavilySearch(query.trim());
    if (!searchData.success) {
      const openAiFallback = await executeOpenAiSearchFallback(query.trim());
      if (openAiFallback) {
        searchData = openAiFallback;
      }
    }

    return res.json({
      success: searchData.success,
      query: query.trim(),
      answer: searchData.answer,
      results: searchData.results,
      formatted: `LIVE_SEARCH_DATA for query "${query.trim()}":\nSummary: ${searchData.answer}\nDetails:\n${searchData.results.map((r: any, i: number) => `[${i+1}] ${r.title}: ${r.snippet || r.url}`).join('\n')}`
    });
  } catch (error: any) {
    console.error("[Realtime Search API Error]:", error);
    return res.status(error.status || 500).json({ error: error.error || error.message || "Search failed" });
  }
});

// Subscription and detailed usage endpoint
app.get("/api/subscription/usage", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    
    try {
      await validateSubscription(supabase, user.id);
    } catch (valErr: any) {
      console.warn("[Subscription Usage] Non-blocking validateSubscription warning:", valErr?.message || valErr);
    }

    const profile = await getSubscription(supabase, user.id);
    const usage = await getUserUsage(supabase, user.id);
    const plan = (profile?.current_plan || 'free').toLowerCase();
    const limits = await getPlanLimits(supabase, plan);

    let totalCapacity = 100;
    if (plan === 'plus') totalCapacity = 2000;
    if (plan === 'pro') totalCapacity = 10000;

    const used = usage?.daily_ai_capacity_used ?? 0;
    const bonus = usage?.rewarded_bonus?.ai_capacity ?? 0;
    const limit = (totalCapacity + bonus) || 100;

    const nearingLimit = limit > 0 ? (used / limit) >= CAPACITY_WARNING_THRESHOLD : false;
    const limitReached = used >= limit;

    const capacity_status = nearingLimit ? "AI usage running low" : "AI usage available";

    res.json({
      usage: usage || {},
      limits: limits || {},
      profile: profile || {},
      capacity_status,
      nearingLimit,
      limitReached,
      tts_used: usage?.tts_characters_used_monthly ?? 0,
      tts_limit: limits?.tts_monthly_limit ?? 10000
    });
  } catch (error: any) {
    console.error("[Subscription Usage API Error]:", error);
    const statusCode = error.status || 500;
    res.status(statusCode).json({ error: error.error || error.message || "Failed to fetch usage info" });
  }
});

// Cancel subscription endpoint
app.post("/api/subscription/cancel", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    await cancelSubscription(supabase, user.id);
    const details = await getSubscription(supabase, user.id);
    res.json({ status: "success", subscription: details });
  } catch (error: any) {
    console.error("[Subscription Cancel API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to cancel subscription" });
  }
});

// Resume subscription endpoint
app.post("/api/subscription/resume", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const profile = await getSubscription(supabase, user.id);
    if (profile.subscription_status === 'CANCELLED') {
      const { error } = await supabase
        .from('profiles')
        .update({ subscription_status: 'ACTIVE', updated_at: new Date().toISOString() })
        .eq('id', user.id);
      if (error) throw error;
    }
    const details = await getSubscription(supabase, user.id);
    res.json({ status: "success", subscription: details });
  } catch (error: any) {
    console.error("[Subscription Resume API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to resume subscription" });
  }
});



// --- Persistent Memory System Endpoints ---

// GET /api/memory - List all memories for user
app.get("/api/memory", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const includeArchived = req.query.includeArchived === 'true';
    const memories = await getServerUserMemories(supabase, user.id, includeArchived);
    res.json({ memories });
  } catch (error: any) {
    console.error("[Memory API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to fetch memories" });
  }
});

// POST /api/memory - Create memory
app.post("/api/memory", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const { memory, category, importance, sourceConversationId } = req.body;
    const result = await saveServerUserMemory(supabase, user.id, memory, category, importance, sourceConversationId);
    if (!result.success) {
      return res.status(400).json({ error: result.error || "Failed to save memory" });
    }
    res.json({ status: "success", memory: result.memory, isDuplicate: result.isDuplicate });
  } catch (error: any) {
    console.error("[Memory API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to create memory" });
  }
});

// PUT /api/memory/:id - Update memory
app.put("/api/memory/:id", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const memoryId = req.params.id;
    const updates = req.body;

    const { data, error } = await supabase
      .from("user_memories")
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq("id", memoryId)
      .eq("user_id", user.id)
      .select()
      .single();

    if (error) throw error;
    res.json({ status: "success", memory: data });
  } catch (error: any) {
    console.error("[Memory API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to update memory" });
  }
});

// DELETE /api/memory/all - Delete all memories
app.delete("/api/memory/all", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const { error } = await supabase
      .from("user_memories")
      .delete()
      .eq("user_id", user.id);

    if (error) throw error;
    res.json({ status: "success" });
  } catch (error: any) {
    console.error("[Memory API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to clear memories" });
  }
});

// DELETE /api/memory/:id - Delete single memory
app.delete("/api/memory/:id", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const memoryId = req.params.id;

    const { error } = await supabase
      .from("user_memories")
      .delete()
      .eq("id", memoryId)
      .eq("user_id", user.id);

    if (error) throw error;
    res.json({ status: "success" });
  } catch (error: any) {
    console.error("[Memory API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to delete memory" });
  }
});

// POST /api/memory/extract - Post-chat memory extraction
app.post("/api/memory/extract", async (req, res) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const { prompt, response, conversationId } = req.body;
    const result = await extractAndStoreMemoriesFromChat(supabase, user.id, prompt, response, conversationId);
    res.json({ status: "success", extractedCount: result.extractedCount, memories: result.memories });
  } catch (error: any) {
    console.error("[Memory Extract API Error]:", error);
    res.status(error.status || 500).json({ error: error.error || error.message || "Failed to extract memories" });
  }
});

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '0.0.0.0' ||
      hostname === '169.254.169.254' ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.local') ||
      hostname.startsWith('10.') ||
      hostname.startsWith('192.168.') ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// API routes
app.all("/api/proxy-image", async (req, res) => {
  const imageUrl = (req.method === "POST" ? req.body.url : (req.query.url || req.body.url)) as string;
  if (!imageUrl || typeof imageUrl !== 'string') return res.status(400).send("URL is required");

  if (!isSafeExternalUrl(imageUrl)) {
    return res.status(400).send("Invalid or untrusted URL.");
  }

  try {
    const response = await fetch(imageUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      }
    });
    if (!response.ok) {
      console.warn(`[Proxy Image] Failed to fetch image (Status ${response.status}) for URL: ${imageUrl.substring(0, 150)}`);
      return res.status(response.status || 500).send(`Failed to proxy image: Status ${response.status}`);
    }
    
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    
    res.setHeader("Content-Type", response.headers.get("Content-Type") || "image/png");
    res.setHeader("Content-Disposition", `attachment; filename="image.png"`);
    res.send(buffer);
  } catch (error: any) {
    console.warn(`[Proxy Image] Connection error while fetching URL: ${imageUrl.substring(0, 150)} - Message: ${error?.message || error}`);
    res.status(500).send("Failed to proxy image due to connection/SSL error");
  }
});

app.post("/api/generate", async (req, res) => {
  return handleGenerate(req, res);
});

app.get("/api/models", async (req, res) => {
  try {
    let userId: string | null = null;
    try {
      const user = await authenticateUser(req);
      userId = user.id;
    } catch (authErr) {
      // Auth token might be missing/invalid during anonymous page visits or setup
    }

    let plan = 'free';
    if (userId) {
      const supabase = getSupabaseAdminClient();
      const subscription = await getSubscription(supabase, userId);
      plan = subscription.current_plan || 'free';
    }

    const availableModels = getAvailableModels(plan as any);
    res.json({ models: availableModels });
  } catch (error: any) {
    console.error("[API Models Error]:", error);
    res.status(500).json({ error: error.message || "Failed to retrieve models" });
  }
});

// --- Provider-Agnostic Payment Integration ---

async function getUsdToNgnRate(): Promise<number> {
  try {
    let client: any = publicSupabase;
    try {
      client = getSupabaseAdminClient();
    } catch {
      client = publicSupabase;
    }

    const { data, error } = await client
      .from('platform_settings')
      .select('value')
      .eq('key', 'billing_fx_rates')
      .maybeSingle();

    const parsedRate = Number(data?.value?.usd_to_ngn);
    if (!error && Number.isFinite(parsedRate) && parsedRate > 0) {
      return parsedRate;
    }
  } catch (err) {
    console.warn('[Billing FX] Failed to read platform_settings, falling back to default rate:', err);
  }

  return DEFAULT_USD_TO_NGN_RATE;
}

// Public Billing FX Rate endpoint (reads admin-editable platform_settings, defaults to 1400)
app.get("/api/billing/exchange-rate", async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  const usdToNgn = await getUsdToNgnRate();
  res.json({ usdToNgn });
});

async function activateIdempotentPayment(
  supabase: any,
  params: {
    reference?: string;
    userId: string;
    planId: 'plus' | 'pro';
    provider: 'paypal' | 'paystack' | 'wittypay' | 'apple' | 'google';
    region: 'nigeria' | 'international';
    interval: 'month' | 'year';
    orderNo?: string;
    paidAmount?: number;
    payMethod?: string;
  }
): Promise<{ alreadyProcessed: boolean }> {
  const { reference, userId, planId, provider, region, interval, orderNo, paidAmount, payMethod } = params;

  if (reference) {
    try {
      const { data: existingTx, error: lookupErr } = await supabase
        .from('payment_transactions')
        .select('reference, status')
        .eq('reference', reference)
        .maybeSingle();

      if (!lookupErr) {
        if (existingTx?.status === 'completed') {
          console.log(`[Payment Idempotency] Reference ${reference} already completed. Skipping duplicate activation.`);
          return { alreadyProcessed: true };
        }

        if (existingTx) {
          const { data: claimedRows, error: claimErr } = await supabase
            .from('payment_transactions')
            .update({
              status: 'completed',
              order_no: orderNo || null,
              paid_amount: paidAmount ?? null,
              pay_method: payMethod || null,
              completed_at: new Date().toISOString()
            })
            .eq('reference', reference)
            .neq('status', 'completed')
            .select('reference');

          if (!claimErr && (!claimedRows || claimedRows.length === 0)) {
            console.log(`[Payment Idempotency] Reference ${reference} claimed concurrently. Skipping duplicate activation.`);
            return { alreadyProcessed: true };
          }
        } else {
          await supabase.from('payment_transactions').insert({
            reference,
            user_id: userId,
            provider,
            plan: planId,
            interval,
            region,
            expected_amount: paidAmount ?? 0,
            paid_amount: paidAmount ?? null,
            currency: region === 'nigeria' && provider === 'wittypay' ? 'NGN' : 'USD',
            status: 'completed',
            order_no: orderNo || null,
            pay_method: payMethod || null,
            completed_at: new Date().toISOString()
          });
        }
      }
    } catch (txErr) {
      console.warn('[Payment Idempotency] Transaction table check skipped:', txErr);
    }
  }

  await activateSubscription(supabase, userId, planId, provider, region, interval);
  return { alreadyProcessed: false };
}

// Generic Checkout Session route
app.post("/api/payment/checkout", async (req, res) => {
  try {
    const { plan, interval, userId, provider: requestedProvider, region } = req.body;
    const origin = req.headers.origin || "https://trelvixai.com";

    if (!userId) return res.status(400).json({ error: 'User ID is required' });
    if (!plan || !interval) return res.status(400).json({ error: 'Plan and interval are required' });

    let authedEmail: string | undefined;
    if (req.headers.authorization) {
      const authedUser = await authenticateUser(req);
      if (authedUser.id !== userId) {
        return res.status(403).json({ error: 'Forbidden: User ID mismatch' });
      }
      authedEmail = authedUser.email;
    }

    const provider = requestedProvider || process.env.ACTIVE_PAYMENT_PROVIDER || 'paypal';

    // Provider validation (STEP 7)
    const validProviders = ['paypal', 'paystack', 'wittypay', 'sandbox', 'apple', 'google'];
    if (!validProviders.includes(provider.toLowerCase())) {
      return res.status(400).json({ error: `Invalid payment provider: ${provider}` });
    }

    // Plan validation (STEP 7)
    const planId = plan.toLowerCase();
    const validPlans = ['free', 'plus', 'pro'];
    if (!validPlans.includes(planId)) {
      return res.status(400).json({ error: `Unknown plan: ${plan}` });
    }

    // Inactive plan validation (STEP 7)
    const planConfig = getPlan(planId as any);
    if (!planConfig) {
      return res.status(400).json({ error: `Unknown plan: ${plan}` });
    }
    if (planConfig.identity.status !== 'active') {
      return res.status(400).json({ error: `Plan is inactive: ${plan}` });
    }

    // Region validation (STEP 7)
    const userRegion = (region || 'international').toLowerCase();
    const validRegions = ['nigeria', 'international'];
    if (!validRegions.includes(userRegion)) {
      return res.status(400).json({ error: `Unknown region: ${region}` });
    }

    if (provider.toLowerCase() === 'wittypay' && userRegion !== 'nigeria') {
      return res.status(400).json({ error: 'WittyPay is only available for Nigerian users.' });
    }

    // Payment configuration check for Paystack (STEP 5 & 7)
    if (provider.toLowerCase() === 'paystack') {
      const paymentConfig = getPaymentConfiguration(planId as any, provider.toLowerCase() as any, userRegion as any) as any;
      if (!paymentConfig || !paymentConfig.planCode) {
        const uppercasePlan = planId.toUpperCase();
        const prettyRegion = userRegion === 'nigeria' ? 'Nigeria' : 'International';
        return res.status(400).json({
          error: `Paystack Plan Code has not yet been configured for ${uppercasePlan} (${prettyRegion}).`
        });
      }
    }

    // Instantiates PayPal, WittyPay, or mock/sandbox provider adapter dynamically
    const adapter = getPaymentAdapter(provider);
    const usdToNgnRate = userRegion === 'nigeria' ? await getUsdToNgnRate() : DEFAULT_USD_TO_NGN_RATE;

    console.log(`[Payment Checkout] Creating session using provider: ${provider} for user: ${userId}`);
    const result = await adapter.createCheckoutSession({
      plan,
      interval,
      userId,
      origin,
      region: userRegion,
      user: { id: userId, email: authedEmail },
      usdToNgnRate
    });

    res.json({ url: result.url });
  } catch (error: any) {
    console.error('[Payment Checkout Error]:', error);
    res.status(error.status || 500).json({ 
      error: error.error || error.message || 'An error occurred during checkout creation',
      code: error.code || 'checkout_error'
    });
  }
});

// WittyPay Return-URL Server Verification (called after browser redirect back from WittyPay)
app.post("/api/payment/wittypay/verify", async (req, res) => {
  try {
    const authedUser = await authenticateUser(req);
    const reference = String(req.body?.reference || req.query?.ref || '').trim();
    if (!reference) {
      return res.status(400).json({ error: 'Transaction reference is required' });
    }

    const wittypay = new WittyPayGatewayAdapter();
    const verified = await wittypay.verifyTransaction(reference);

    if (verified.userId !== authedUser.id) {
      return res.status(403).json({ error: 'Forbidden: Transaction does not belong to authenticated user' });
    }

    const supabase = getSupabaseAdminClient();
    const { alreadyProcessed } = await activateIdempotentPayment(supabase, {
      reference: verified.reference,
      userId: verified.userId,
      planId: verified.plan,
      provider: 'wittypay',
      region: 'nigeria',
      interval: verified.interval,
      orderNo: verified.orderNo,
      paidAmount: verified.amount,
      payMethod: verified.payMethod
    });

    const subscription = await getSubscription(supabase, authedUser.id);
    res.json({
      verified: true,
      alreadyProcessed,
      reference: verified.reference,
      subscription
    });
  } catch (error: any) {
    console.error('[WittyPay Verify Error]:', error);
    res.status(error.status || 400).json({
      verified: false,
      error: error.error || error.message || 'Failed to verify WittyPay payment'
    });
  }
});

// Generic Webhook Processing route
app.post("/api/payment/webhook", async (req: any, res) => {
  const provider = req.query.provider || process.env.ACTIVE_PAYMENT_PROVIDER || 'paypal';
  
  try {
    const adapter = getPaymentAdapter(provider);
    const result = await adapter.verifyWebhook(req.headers, req.rawBody);

    if (result) {
      const { userId, plan, interval, provider: resolvedProvider, region: resolvedRegion, eventType, reference, orderNo, paidAmount, payMethod } = result;
      console.log(`[Payment Webhook] Webhook validated via ${resolvedProvider} (${eventType}) for user: ${userId}`);

      const supabase = getSupabaseAdminClient();
      const targetRegion = resolvedRegion || (resolvedProvider === 'wittypay' ? 'nigeria' : 'international');

      if (eventType === 'subscription.cancelled' || eventType === 'customer.subscription.deleted') {
        await cancelSubscription(supabase, userId);
      } else if (eventType === 'invoice.payment_failed' || eventType === 'subscription.expired') {
        await expireSubscription(supabase, userId);
      } else if (eventType === 'invoice.paid') {
        await renewSubscription(supabase, userId, (interval || 'month') as any);
      } else {
        const planId = plan ? (plan.toLowerCase() as any) : 'plus';
        await activateIdempotentPayment(supabase, {
          reference,
          userId,
          planId,
          provider: resolvedProvider as any,
          region: targetRegion,
          interval: (interval || 'month') as any,
          orderNo,
          paidAmount,
          payMethod
        });
      }
    } else {
      console.log(`[Payment Webhook] Event processed but did not require profile updates.`);
    }

    res.json({ received: true });
  } catch (err: any) {
    console.error(`[Payment Webhook Error] (${provider}): ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
});

// --- ElevenLabs Text to Speech Integration ---

let voicesCache: {
  data: any[];
  timestamp: number;
} | null = null;
const CACHE_TTL_MS = 60 * 1000; // 1-minute memory cache for ElevenLabs voices list

/**
 * Fetches the voices from ElevenLabs or retrieves them from the local short-term memory cache.
 */
async function getElevenLabsVoices(apiKey: string): Promise<any[]> {
  const now = Date.now();
  if (voicesCache && (now - voicesCache.timestamp < CACHE_TTL_MS)) {
    return voicesCache.data;
  }

  console.log("[TextToSpeech] Fetching voices from ElevenLabs API...");
  const response = await fetch("https://api.elevenlabs.io/v1/voices", {
    method: "GET",
    headers: {
      "xi-api-key": apiKey,
    },
  });

  if (!response.ok) {
    let errorDetails = "";
    try {
      const errJson = await response.json();
      errorDetails = errJson?.detail?.message || JSON.stringify(errJson);
    } catch {
      errorDetails = await response.text();
    }
    throw new Error(`ElevenLabs API failed with status ${response.status}: ${errorDetails}`);
  }

  const json = await response.json();
  const rawVoices = json.voices || [];
  const processedVoices = rawVoices.map((v: any) => ({
    voice_id: v.voice_id,
    name: v.name,
    category: v.category,
    labels: v.labels || {},
    preview_url: v.preview_url || "",
  }));

  voicesCache = {
    data: processedVoices,
    timestamp: now,
  };

  return processedVoices;
}

/**
 * Endpoint to retrieve available ElevenLabs voices.
 */
async function handleGetVoices(req: express.Request, res: express.Response) {
  console.log("[TTS] [Voices] Voices list request received");
  
  try {
    const user = await authenticateUser(req);
    console.log(`[TTS] [Voices] Authenticated user: ${user.email} (ID: ${user.id})`);

    const elevenLabsApiKey = process.env.ELEVENLABS_API_KEY;
    if (!elevenLabsApiKey) {
      console.error("[TTS] [ElevenLabs] Missing ELEVENLABS_API_KEY in environment");
      return res.status(500).json({ error: "ElevenLabs API Key is missing in server configuration." });
    }

    const voices = await getElevenLabsVoices(elevenLabsApiKey);
    console.log(`[TTS] [ElevenLabs] Successfully loaded ${voices.length} voices`);
    return res.json({ voices });
  } catch (err: any) {
    if (err.status) {
      return res.status(err.status).json({ error: err.error });
    }
    console.error("[TTS] [Voices] Failed to retrieve voices:", err);
    return res.status(500).json({ error: err.message || "Failed to retrieve voices from ElevenLabs." });
  }
}

app.get("/api/text-to-speech/voices", handleGetVoices);
app.get("/api/tools/text-to-speech/voices", handleGetVoices);

// --- Provider-Agnostic TTS Architecture ---

export interface TTSProvider {
  name: string;
  generateSpeech(params: {
    text: string;
    voiceId: string;
    modelId: string;
    stability?: number;
    similarity?: number;
    style?: number;
  }): Promise<{
    buffer: Buffer;
    latencyMs: number;
    modelUsed: string;
    voiceUsed: string;
  }>;
}

const ElevenLabsProvider: TTSProvider = {
  name: "elevenlabs",
  async generateSpeech({ text, voiceId, modelId, stability, similarity, style }) {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
      throw new Error("ElevenLabs API Key is missing in server configuration.");
    }

    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "xi-api-key": apiKey,
        "accept": "audio/mpeg"
      },
      body: JSON.stringify({
        text,
        model_id: modelId,
        voice_settings: {
          stability: stability ?? 0.75,
          similarity_boost: similarity ?? 0.85,
          style: style ?? 0.0
        }
      })
    });

    if (!response.ok) {
      let errorDetails = "";
      try {
        const errJson = await response.json();
        errorDetails = errJson?.detail?.message || JSON.stringify(errJson);
      } catch {
        errorDetails = await response.text();
      }
      throw new Error(`ElevenLabs API failed with status ${response.status}: ${errorDetails}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      latencyMs: 0, // Calculated accurately by the handler
      modelUsed: modelId,
      voiceUsed: voiceId
    };
  }
};

const activeProvider: TTSProvider = ElevenLabsProvider;

// Text to Speech Generation Endpoint
app.post("/api/tools/text-to-speech", async (req, res) => {
  const requestId = crypto.randomUUID();
  console.log(`[TTS][Request: ${requestId}] Speech synthesis request received`);

  let user: any = null;
  let supabase: any = null;

  try {
    user = await authenticateUser(req);
    console.log(`[TTS][Request: ${requestId}] Authenticated User: ${user.email} (ID: ${user.id})`);
  } catch (err: any) {
    console.error(`[TTS][Request: ${requestId}] Authentication failed:`, err);
    if (err.status) {
      return res.status(err.status).json({ error: err.error });
    }
    return res.status(500).json({ error: "Failed to initialize request authorization." });
  }

  try {
    supabase = getSupabaseAdminClient();
  } catch (err: any) {
    console.error(`[TTS][Request: ${requestId}] [Database Client Failed] Exception during initialization:`, err.message);
    return res.status(500).json({ error: `Database configuration error: ${err.message}` });
  }

  const { text, voice, voiceId, model, modelId, speed = 1.0, stability = 0.75, similarity = 0.85, style = 0.0 } = req.body;
  
  // Extract and prefer explicit ElevenLabs parameters over legacy fields
  const targetVoiceId = voiceId || voice;
  let targetModelId = modelId || model || "eleven_turbo_v2_5";

  // Sanitize and map legacy OpenAI models to valid ElevenLabs models
  if (targetModelId === "tts-1" || targetModelId === "gpt-4o-mini-tts" || targetModelId === "gpt-4o-tts") {
    targetModelId = "eleven_turbo_v2_5";
  } else if (targetModelId === "tts-1-hd") {
    targetModelId = "eleven_multilingual_v2";
  }

  // Validate the ElevenLabs model ID defensively
  const VALID_ELEVENLABS_MODELS = [
    "eleven_turbo_v2_5",
    "eleven_multilingual_v2",
    "eleven_monolingual_v1",
    "eleven_turbo_v2",
    "eleven_flash_v2_5",
    "eleven_flash_v2"
  ];

  if (!VALID_ELEVENLABS_MODELS.includes(targetModelId)) {
    console.error(`[TTS][Request: ${requestId}] Invalid model ID requested: "${targetModelId}"`);
    return res.status(400).json({
      error: `Invalid model ID: "${targetModelId}". Please select a valid ElevenLabs model (e.g., "eleven_turbo_v2_5" or "eleven_multilingual_v2").`
    });
  }

  if (!text || typeof text !== "string" || !text.trim()) {
    console.error(`[TTS][Request: ${requestId}] Validation failed: text payload is empty`);
    return res.status(400).json({ error: "Text payload is required." });
  }

  if (!targetVoiceId) {
    console.error(`[TTS][Request: ${requestId}] Validation failed: voice ID is missing`);
    return res.status(400).json({ error: "Voice ID is required." });
  }

  const characterCount = text.length;

  // 1. Check Subscriptions and Plan Limits using the Centralized Limit Engine
  let ttsReservation: CapacityReservation;
  try {
    ttsReservation = await reserveCapacity(supabase, user.id, 'tts', characterCount);
  } catch (err: any) {
    console.error(`[TTS][Request: ${requestId}] Central limit check and reservation failed:`, err.message);
    return res.status(500).json({ error: "Failed to verify character usage limit." });
  }

  if (!ttsReservation.allowed) {
    console.warn(`[TTS][Request: ${requestId}] Limit validation rejected request. Reason: ${ttsReservation.reason}`);
    return res.status(403).json({ error: ttsReservation.reason || "Monthly character limit reached." });
  }

  let ttsCommitted = false;
  console.log(`[TTS][Request: ${requestId}] Limits Validated and ${characterCount} characters reserved`);

  // Resolve human-readable voice name dynamically in backend if possible
  let voiceName = targetVoiceId;
  const elevenLabsApiKey = process.env.ELEVENLABS_API_KEY;
  if (elevenLabsApiKey) {
    try {
      const voices = await getElevenLabsVoices(elevenLabsApiKey);
      const foundVoice = voices.find((v: any) => v.voice_id === targetVoiceId);
      if (foundVoice) {
        voiceName = foundVoice.name;
      }
    } catch (vErr: any) {
      console.warn(`[TTS][Request: ${requestId}] Voice name dynamic resolution warning:`, vErr?.message || vErr);
    }
  }

  // 3. Create Pending Generation Record - Fail loudly, do not continue on failure
  let generationId: string | null = null;
  const createdAt = new Date().toISOString();

  try {
    const { data: genLog, error: insertErr } = await supabase
      .from("tts_generations")
      .insert({
        user_id: user.id,
        character_count: characterCount,
        selected_voice: targetVoiceId,
        selected_model: targetModelId,
        generation_status: "pending",
        provider: activeProvider.name,
        voice_id: targetVoiceId,
        metadata: {
          original_text: text,
          text_snippet: text.slice(0, 80) + (text.length > 80 ? "..." : ""),
          voice_id: targetVoiceId,
          voice_name: voiceName,
          selected_model: targetModelId,
          speed: speed,
          created_at: createdAt,
          request_id: requestId
        }
      })
      .select("id")
      .single();

    if (insertErr) {
      console.error(`[TTS][Request: ${requestId}] [Database insert failed] Error creating log record:`, insertErr);
      return res.status(500).json({ error: `Failed to record speech generation history: ${insertErr.message}` });
    }

    if (!genLog) {
      console.error(`[TTS][Request: ${requestId}] [Database insert failed] No generation log returned`);
      return res.status(500).json({ error: "Failed to create speech generation log." });
    }

    generationId = genLog.id;
    console.log(`[TTS][Request: ${requestId}] Pending Record Created (ID: ${generationId})`);
  } catch (dbInsertErr: any) {
    console.error(`[TTS][Request: ${requestId}] [Database insert failed] Exception during insert:`, dbInsertErr?.message || dbInsertErr);
    return res.status(500).json({ error: `Database insert exception: ${dbInsertErr?.message || dbInsertErr}` });
  }

  // 4. Generate audio via our provider abstraction
  console.log(`[TTS][Request: ${requestId}] ${activeProvider.name.toUpperCase()} Generation Started`);
  const startTime = Date.now();
  let audioBuffer: Buffer;
  let latencyMs = 0;

  try {
    const generationResult = await activeProvider.generateSpeech({
      text,
      voiceId: targetVoiceId,
      modelId: targetModelId,
      stability,
      similarity,
      style
    });

    audioBuffer = generationResult.buffer;
    latencyMs = Date.now() - startTime;
    console.log(`[TTS][Request: ${requestId}] ${activeProvider.name.toUpperCase()} Generation Completed (${latencyMs} ms)`);
  } catch (providerErr: any) {
    const errorMsg = providerErr?.message || "Speech synthesis failed.";
    console.error(`[TTS][Request: ${requestId}] [Generation Failed] Provider Error:`, errorMsg);

    // Refund reserved character quota so failed synthesis is not charged
    if (!ttsCommitted) {
      await refundTtsUsage(supabase, user.id, characterCount, ttsReservation?.reservationId);
    }

    // Update state to failed in DB so it doesn't get stuck in pending
    if (generationId) {
      try {
        await supabase
          .from("tts_generations")
          .update({
            generation_status: "failed",
            metadata: {
              original_text: text,
              text_snippet: text.slice(0, 80) + (text.length > 80 ? "..." : ""),
              voice_id: targetVoiceId,
              voice_name: voiceName,
              selected_model: targetModelId,
              speed: speed,
              created_at: createdAt,
              completed_at: new Date().toISOString(),
              request_id: requestId,
              failure_reason: errorMsg,
              provider_error: errorMsg
            }
          })
          .eq("id", generationId);
        console.log(`[TTS][Request: ${requestId}] Record status updated to 'failed' in database`);
      } catch (failedUpdateErr: any) {
        console.error(`[TTS][Request: ${requestId}] Failed to mark record as failed in database:`, failedUpdateErr?.message || failedUpdateErr);
      }
    }

    return res.status(520).json({ error: errorMsg });
  }

  // 5. Attempt Database Completion Update (Non-destructive: we return audio anyway even if this fails)
  ttsCommitted = true;
  const completedAt = new Date().toISOString();
  const totalDurationMs = Date.now() - startTime;

  console.log(`[TTS][Request: ${requestId}] Attempting Database Completion Update`);
  try {
    const { error: updateErr } = await supabase
      .from("tts_generations")
      .update({
        generation_status: "completed",
        generation_time_ms: totalDurationMs,
        file_size_bytes: audioBuffer.length,
        metadata: {
          original_text: text,
          text_snippet: text.slice(0, 80) + (text.length > 80 ? "..." : ""),
          voice_id: targetVoiceId,
          voice_name: voiceName,
          selected_model: targetModelId,
          speed: speed,
          created_at: createdAt,
          completed_at: completedAt,
          audio_base64: audioBuffer.toString("base64"),
          request_id: requestId,
          generation_duration_ms: totalDurationMs,
          provider_latency_ms: latencyMs,
          audio_size_bytes: audioBuffer.length,
          provider: activeProvider.name,
          provider_model: targetModelId,
          provider_voice: targetVoiceId
        }
      })
      .eq("id", generationId);

    if (updateErr) {
      console.error(`[TTS][Request: ${requestId}] [Database Update Failed] CRITICAL error updating record:`, updateErr);
      console.error(`[TTS][Request: ${requestId}] [CRITICAL] Speech generated successfully but the history update failed. ID: ${generationId}`);
    } else {
      console.log(`[TTS][Request: ${requestId}] Database Updated Successfully`);

      // Character count was already reserved in user_usage_tracking upfront.
      // Now sync legacy profiles.tts_characters_used in sync for complete safety.
      try {
        const { data: currentProfile } = await supabase
          .from("profiles")
          .select("tts_characters_used")
          .eq("id", user.id)
          .single();
        const updatedUsed = (currentProfile?.tts_characters_used || 0) + characterCount;
        await supabase
          .from("profiles")
          .update({ tts_characters_used: updatedUsed })
          .eq("id", user.id);
      } catch (quotaErr: any) {
        console.warn(`[TTS][Request: ${requestId}] Legacy quota update exception:`, quotaErr?.message || quotaErr);
      }
    }
  } catch (dbUpdateException: any) {
    console.error(`[TTS][Request: ${requestId}] [Database Update Failed] Exception during update:`, dbUpdateException?.message || dbUpdateException);
    console.error(`[TTS][Request: ${requestId}] [CRITICAL] Exception updating generation status. Audio generated successfully but untracked. ID: ${generationId}`);
  }

  // 6. Return successfully generated audio to user
  console.log(`[TTS][Request: ${requestId}] Returned Audio`);
  res.set({
    "Content-Type": "audio/mpeg",
    "Content-Length": audioBuffer.length,
    "Accept-Ranges": "bytes"
  });
  return res.send(audioBuffer);
});

// Retrieve generated past audio from tracking database
app.get("/api/tools/text-to-speech/retrieve/:id", async (req, res) => {
  const retrieveRequestId = crypto.randomUUID();
  console.log(`[TTS][Request: ${retrieveRequestId}] Retrieval request received for ID: ${req.params.id}`);

  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const { id } = req.params;

    if (!id) {
      console.error(`[TTS][Request: ${retrieveRequestId}] Missing generation ID parameter`);
      return res.status(400).json({ error: "Generation ID parameter is required." });
    }

    console.log(`[TTS][Request: ${retrieveRequestId}] Fetching generation ${id} for user ${user.email}`);

    const { data: genLog, error: fetchErr } = await supabase
      .from("tts_generations")
      .select("metadata")
      .eq("id", id)
      .eq("user_id", user.id)
      .single();

    if (fetchErr || !genLog || !genLog.metadata?.audio_base64) {
      console.warn(`[TTS][Request: ${retrieveRequestId}] Record or audio not found for ID: ${id}`);
      return res.status(404).json({ error: "Audio record or playback data not found." });
    }

    const buffer = Buffer.from(genLog.metadata.audio_base64, "base64");
    res.set({
      "Content-Type": "audio/mpeg",
      "Content-Length": buffer.length
    });
    console.log(`[TTS][Request: ${retrieveRequestId}] Audio retrieved successfully`);
    return res.send(buffer);
  } catch (err: any) {
    if (err.status) {
      return res.status(err.status).json({ error: err.error });
    }
    console.error(`[TTS][Request: ${retrieveRequestId}] Exception during audio retrieval:`, err?.message || err);
    return res.status(500).json({ error: err?.message || "Failed to retrieve past audio track." });
  }
});

// Video Studio Generation Endpoint
const handleVideoGeneration = async (req: express.Request, res: express.Response) => {
  const requestId = crypto.randomUUID();
  console.log(`[VideoStudio][Request: ${requestId}] Video generation request received`);

  let user: any = null;
  let supabase: any = null;

  try {
    user = await authenticateUser(req);
    console.log(`[VideoStudio][Request: ${requestId}] Authenticated User: ${user.email} (ID: ${user.id})`);
  } catch (err: any) {
    console.error(`[VideoStudio][Request: ${requestId}] Authentication failed:`, err);
    if (err.status) {
      return res.status(err.status).json({ error: err.error });
    }
    return res.status(500).json({ error: "Failed to initialize request authorization." });
  }

  try {
    supabase = getSupabaseAdminClient();
  } catch (err: any) {
    console.error(`[VideoStudio][Request: ${requestId}] Database client initialization failed:`, err.message);
    return res.status(500).json({ error: `Database configuration error: ${err.message}` });
  }

  const {
    prompt,
    negativePrompt,
    quality = "creative",
    model = "sora-1.0-turbo",
    duration = "10s",
    resolution = "1080p",
    aspectRatio = "16:9",
    inputImage,
    fps = "24 fps",
    cameraMotion,
    motionStrength
  } = req.body || {};

  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    console.error(`[VideoStudio][Request: ${requestId}] Validation failed: empty prompt`);
    return res.status(400).json({ error: "A descriptive prompt is required for video generation." });
  }

  // Determine feature key based on quality ('creative' vs 'super-creative')
  const isSuperCreative = quality === 'super-creative' || quality === 'super_creative';
  const resolvedQuality: 'creative' | 'super-creative' = isSuperCreative ? 'super-creative' : 'creative';
  const featureKey = isSuperCreative ? 'video_generation_super_creative' : 'video_generation_creative';

  // 1. Check Subscriptions and Plan Limits using Centralized Limit Engine
  let videoReservation: CapacityReservation;

  try {
    videoReservation = await reserveCapacity(supabase, user.id, featureKey, 1, { quality: resolvedQuality });
  } catch (err: any) {
    console.error(`[VideoStudio][Request: ${requestId}] Limit reservation exception:`, err.message);
    return res.status(500).json({ error: "Failed to verify daily AI capacity limit." });
  }

  if (!videoReservation.allowed) {
    console.warn(`[VideoStudio][Request: ${requestId}] Limit check rejected: ${videoReservation.reason}`);
    return res.status(403).json({ 
      error: videoReservation.reason || "Daily AI capacity exhausted. Please upgrade your plan.",
      code: videoReservation.code || "CAPACITY_EXHAUSTED"
    });
  }

  let videoCommitted = false;

  try {
    // 2. Obtain Video Provider (OpenAI Sora)
    const provider = getVideoProvider("openai");
    console.log(`[VideoStudio][Request: ${requestId}] Generating video with provider: ${provider.name}, quality: ${resolvedQuality}`);

    const startTime = Date.now();
    const result = await provider.generateVideo({
      prompt,
      negativePrompt,
      quality: resolvedQuality,
      duration,
      resolution,
      aspectRatio,
      fps,
      cameraMotion,
      motionStrength,
      inputImage
    });
    const generationTimeMs = Date.now() - startTime;

    // 3. Mark success and update legacy fields without double charging capacity
    videoCommitted = true;
    await recordUsageSuccess(supabase, user.id, featureKey, 1, videoReservation.reservationId);
    const remainingCapacity = await getRemainingCapacity(supabase, user.id);

    // 4. Record generation in database (video_generations) with complete fields
    let dbRecordId = result.id;
    const initialVideoUrl = result.videoUrl || `/api/tools/video-studio/content/${result.providerJobId}`;
    const initialThumbUrl = result.thumbnailUrl || `/api/tools/video-studio/content/${result.providerJobId}?variant=thumbnail`;

    try {
      const insertData = {
        user_id: user.id,
        prompt: result.prompt,
        negative_prompt: result.negativePrompt || negativePrompt || null,
        quality: resolvedQuality,
        selected_model: result.modelUsed,
        provider: result.provider,
        provider_job_id: result.providerJobId,
        duration: result.duration,
        resolution: result.resolution,
        aspect_ratio: result.aspectRatio,
        video_url: initialVideoUrl,
        thumbnail_url: initialThumbUrl,
        status: result.status || "generating",
        generation_status: result.status || "generating",
        created_at: result.createdAt || new Date().toISOString(),
        completed_at: result.completedAt || (result.status === 'completed' ? new Date().toISOString() : null),
        generation_time: result.generationTimeMs || generationTimeMs,
        cost_estimate: result.costEstimateUsd,
        input_image_url: inputImage || null,
        metadata: {
          fps,
          camera_motion: cameraMotion,
          motion_strength: motionStrength,
          request_id: requestId
        }
      };

      const { data: inserted, error: dbErr } = await supabase
        .from("video_generations")
        .insert(insertData)
        .select("id")
        .maybeSingle();

      if (inserted?.id) {
        dbRecordId = inserted.id;
      } else if (dbErr) {
        console.warn(`[VideoStudio][Request: ${requestId}] Notice logging to video_generations table:`, dbErr?.message || dbErr);
      }
    } catch (dbErr: any) {
      console.warn(`[VideoStudio][Request: ${requestId}] Notice logging to video_generations table:`, dbErr?.message || dbErr);
    }

    return res.json({
      success: true,
      video: {
        id: dbRecordId,
        providerJobId: result.providerJobId,
        videoUrl: initialVideoUrl,
        thumbnailUrl: initialThumbUrl,
        prompt: result.prompt,
        negativePrompt: result.negativePrompt,
        quality: resolvedQuality,
        model: result.modelUsed,
        duration: result.duration,
        resolution: result.resolution,
        aspectRatio: result.aspectRatio,
        costEstimate: result.costEstimateUsd,
        generationTimeMs,
        createdAt: result.createdAt,
        status: result.status || "generating"
      },
      remainingCapacity
    });
  } catch (genErr: any) {
    console.error(`[VideoStudio][Request: ${requestId}] Generation error:`, genErr);
    if (!videoCommitted && videoReservation?.cost) {
      try {
        await refundCapacity(supabase, user.id, videoReservation.cost, videoReservation.reservationId);
      } catch (refErr) {
        console.warn("[VideoStudio] Failed to refund capacity on error:", refErr);
      }
    }
    const status = genErr?.status && typeof genErr.status === 'number' && genErr.status >= 400 && genErr.status < 600 ? genErr.status : 500;
    return res.status(status).json({
      error: genErr?.message || "An error occurred while generating the video.",
      details: genErr?.details || null
    });
  }
};

/**
 * Helper to download video & thumbnail from OpenAI and persist to Supabase Storage if possible.
 */
async function persistVideoToSupabaseStorage(supabase: any, userId: string, providerJobId: string): Promise<{ videoUrl: string; thumbnailUrl: string }> {
  const defaultVideoUrl = `/api/tools/video-studio/content/${providerJobId}`;
  const defaultThumbUrl = `/api/tools/video-studio/content/${providerJobId}?variant=thumbnail`;
  
  if (!supabase || !userId || !providerJobId) {
    return { videoUrl: defaultVideoUrl, thumbnailUrl: defaultThumbUrl };
  }

  try {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return { videoUrl: defaultVideoUrl, thumbnailUrl: defaultThumbUrl };

    const videoRes = await fetch(`https://api.openai.com/v1/videos/${providerJobId}/content?variant=video`, {
      headers: { Authorization: `Bearer ${apiKey}` }
    });

    if (!videoRes.ok) return { videoUrl: defaultVideoUrl, thumbnailUrl: defaultThumbUrl };

    const videoBuffer = Buffer.from(await videoRes.arrayBuffer());
    const bucketName = "videos";
    const videoPath = `${userId}/${providerJobId}.mp4`;

    const { error: uploadErr } = await supabase.storage
      .from(bucketName)
      .upload(videoPath, videoBuffer, {
        contentType: "video/mp4",
        upsert: true
      });

    if (uploadErr) {
      console.warn(`[VideoStorage] Supabase storage upload notice for ${providerJobId}:`, uploadErr.message);
      return { videoUrl: defaultVideoUrl, thumbnailUrl: defaultThumbUrl };
    }

    const { data: publicUrlData } = supabase.storage.from(bucketName).getPublicUrl(videoPath);
    const permanentVideoUrl = publicUrlData?.publicUrl || defaultVideoUrl;

    let permanentThumbUrl = defaultThumbUrl;
    try {
      const thumbRes = await fetch(`https://api.openai.com/v1/videos/${providerJobId}/content?variant=thumbnail`, {
        headers: { Authorization: `Bearer ${apiKey}` }
      });
      if (thumbRes.ok) {
        const thumbBuffer = Buffer.from(await thumbRes.arrayBuffer());
        const thumbPath = `${userId}/${providerJobId}_thumb.png`;
        const { error: thumbUploadErr } = await supabase.storage
          .from(bucketName)
          .upload(thumbPath, thumbBuffer, {
            contentType: "image/png",
            upsert: true
          });
        if (!thumbUploadErr) {
          const { data: thumbUrlData } = supabase.storage.from(bucketName).getPublicUrl(thumbPath);
          if (thumbUrlData?.publicUrl) permanentThumbUrl = thumbUrlData.publicUrl;
        }
      }
    } catch (tErr) {
      console.warn(`[VideoStorage] Thumbnail storage notice for ${providerJobId}:`, tErr);
    }

    return { videoUrl: permanentVideoUrl, thumbnailUrl: permanentThumbUrl };
  } catch (err) {
    console.warn(`[VideoStorage] Error persisting video to Supabase Storage:`, err);
    return { videoUrl: defaultVideoUrl, thumbnailUrl: defaultThumbUrl };
  }
}

app.post("/api/tools/video-studio", handleVideoGeneration);
app.post("/api/video/generate", handleVideoGeneration);

// Poll video generation status for async jobs
const handlePollVideoStatus = async (req: express.Request, res: express.Response) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const id = req.params.id;

    let item: any = null;
    const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(id);

    if (isUuid) {
      const { data } = await supabase
        .from("video_generations")
        .select("*")
        .eq("id", id)
        .eq("user_id", user.id)
        .maybeSingle();
      item = data;
    }

    if (!item) {
      const { data } = await supabase
        .from("video_generations")
        .select("*")
        .eq("provider_job_id", id)
        .eq("user_id", user.id)
        .maybeSingle();
      item = data;
    }

    const providerJobId = item?.provider_job_id || id;

    if (item && (item.status === 'completed' || item.generation_status === 'completed') && item.video_url) {
      return res.json({
        success: true,
        video: {
          id: item.id,
          providerJobId: item.provider_job_id || id,
          videoUrl: item.video_url,
          thumbnailUrl: item.thumbnail_url || `/api/tools/video-studio/content/${providerJobId}?variant=thumbnail`,
          prompt: item.prompt,
          quality: item.quality || 'creative',
          model: item.selected_model,
          duration: item.duration,
          aspectRatio: item.aspect_ratio,
          status: 'completed',
          createdAt: item.created_at,
          completedAt: item.completed_at
        }
      });
    }

    // Poll OpenAI provider for update
    const provider = getVideoProvider("openai");
    if (provider.pollVideoStatus && providerJobId) {
      try {
        const updatedResult = await provider.pollVideoStatus(providerJobId);

        if (updatedResult.status === 'completed') {
          const stored = await persistVideoToSupabaseStorage(supabase, user.id, providerJobId);
          const finalVideoUrl = stored.videoUrl || updatedResult.videoUrl || `/api/tools/video-studio/content/${providerJobId}`;
          const finalThumbUrl = stored.thumbnailUrl || updatedResult.thumbnailUrl || `/api/tools/video-studio/content/${providerJobId}?variant=thumbnail`;
          const completedAtTime = updatedResult.completedAt || new Date().toISOString();

          // Update database by ID or providerJobId
          if (item?.id) {
            await supabase
              .from("video_generations")
              .update({
                video_url: finalVideoUrl,
                thumbnail_url: finalThumbUrl,
                status: 'completed',
                generation_status: 'completed',
                completed_at: completedAtTime
              })
              .eq("id", item.id);
          } else {
            await supabase
              .from("video_generations")
              .update({
                video_url: finalVideoUrl,
                thumbnail_url: finalThumbUrl,
                status: 'completed',
                generation_status: 'completed',
                completed_at: completedAtTime
              })
              .eq("provider_job_id", providerJobId)
              .eq("user_id", user.id);
          }

          return res.json({
            success: true,
            video: {
              id: item?.id || providerJobId,
              providerJobId: providerJobId,
              videoUrl: finalVideoUrl,
              thumbnailUrl: finalThumbUrl,
              prompt: updatedResult.prompt || item?.prompt || '',
              quality: item?.quality || 'creative',
              model: updatedResult.modelUsed || item?.selected_model || 'sora-2',
              duration: updatedResult.duration || item?.duration,
              resolution: updatedResult.resolution || item?.resolution,
              aspectRatio: updatedResult.aspectRatio || item?.aspect_ratio,
              status: 'completed',
              progress: 100,
              createdAt: item?.created_at || updatedResult.createdAt,
              completedAt: completedAtTime
            }
          });
        } else if (updatedResult.status === 'failed') {
          if (item?.id) {
            await supabase
              .from("video_generations")
              .update({
                status: 'failed',
                generation_status: 'failed'
              })
              .eq("id", item.id);
          }

          return res.status(400).json({
            error: updatedResult.error || "OpenAI video generation failed.",
            status: 'failed'
          });
        }

        return res.json({
          success: true,
          video: {
            id: item?.id || providerJobId,
            providerJobId: providerJobId,
            videoUrl: updatedResult.videoUrl || `/api/tools/video-studio/content/${providerJobId}`,
            thumbnailUrl: updatedResult.thumbnailUrl || item?.thumbnail_url || `/api/tools/video-studio/content/${providerJobId}?variant=thumbnail`,
            prompt: updatedResult.prompt || item?.prompt || '',
            quality: item?.quality || 'creative',
            model: updatedResult.modelUsed || item?.selected_model || 'sora-2',
            duration: updatedResult.duration || item?.duration,
            resolution: updatedResult.resolution || item?.resolution,
            aspectRatio: updatedResult.aspectRatio || item?.aspect_ratio,
            status: updatedResult.status || 'generating',
            progress: updatedResult.progress ?? 50,
            rawStatus: updatedResult.rawStatus,
            error: updatedResult.error,
            createdAt: item?.created_at || updatedResult.createdAt,
            completedAt: updatedResult.completedAt
          }
        });
      } catch (pollErr: any) {
        console.error(`[VideoStudio] Polling error for job ${providerJobId}:`, pollErr);
        if (!item) {
          return res.status(404).json({ error: "Video generation record not found." });
        }
        const pollStatus = pollErr?.status && typeof pollErr.status === 'number' && pollErr.status >= 400 && pollErr.status < 600 ? pollErr.status : 500;
        return res.status(pollStatus).json({
          error: pollErr?.message || "Failed to poll video generation status.",
          details: pollErr?.details || null
        });
      }
    }

    if (!item) {
      return res.status(404).json({ error: "Video generation record not found." });
    }

    return res.json({
      success: true,
      video: {
        id: item.id,
        providerJobId: item.provider_job_id,
        status: item.status || item.generation_status || 'generating',
        prompt: item.prompt,
        quality: item.quality || 'creative',
        createdAt: item.created_at
      }
    });
  } catch (err: any) {
    if (err.status) return res.status(err.status).json({ error: err.error || err.message });
    return res.status(500).json({ error: "Failed to poll video generation status." });
  }
};

app.get("/api/tools/video-studio/status/:id", handlePollVideoStatus);
app.get("/api/video/status/:id", handlePollVideoStatus);

// Proxy downloadable video content or thumbnail from OpenAI GET /videos/{id}/content
const handleVideoContentProxy = async (req: express.Request, res: express.Response) => {
  try {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      return res.status(500).send("OPENAI_API_KEY is missing on server.");
    }
    const id = req.params.id;
    const variant = req.query.variant ? String(req.query.variant) : 'video';
    const response = await fetch(`https://api.openai.com/v1/videos/${id}/content?variant=${variant}`, {
      headers: {
        "Authorization": `Bearer ${apiKey}`
      }
    });
    if (!response.ok) {
      return res.status(response.status).send(`Failed to fetch video content from OpenAI: ${response.statusText}`);
    }
    const contentType = response.headers.get("content-type") || (variant === 'thumbnail' ? 'image/png' : 'video/mp4');
    res.setHeader("Content-Type", contentType);
    const arrayBuffer = await response.arrayBuffer();
    return res.send(Buffer.from(arrayBuffer));
  } catch (err: any) {
    console.error("[VideoStudio] Error proxying video content:", err);
    return res.status(500).send("Error streaming video content.");
  }
};

app.get("/api/tools/video-studio/content/:id", handleVideoContentProxy);
app.get("/api/video/content/:id", handleVideoContentProxy);

// Delete a generated video
const handleDeleteVideo = async (req: express.Request, res: express.Response) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();
    const id = req.params.id;

    const { error } = await supabase
      .from("video_generations")
      .delete()
      .eq("id", id)
      .eq("user_id", user.id);

    if (error) {
      console.warn("[VideoStudio] Delete error:", error.message);
      return res.status(500).json({ error: "Failed to delete video record." });
    }

    return res.json({ success: true, message: "Video deleted successfully." });
  } catch (err: any) {
    if (err.status) return res.status(err.status).json({ error: err.error });
    return res.status(500).json({ error: "An error occurred while deleting video." });
  }
};

app.delete("/api/tools/video-studio/:id", handleDeleteVideo);
app.delete("/api/video/:id", handleDeleteVideo);

// Retrieve user's video generation history
const handleGetVideoGenerations = async (req: express.Request, res: express.Response) => {
  try {
    const user = await authenticateUser(req);
    const supabase = getSupabaseAdminClient();

    const { data: items, error } = await supabase
      .from("video_generations")
      .select("*")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false });

    if (error) {
      console.warn("[VideoStudio] Error querying video_generations:", error.message);
      return res.json({ success: true, videos: [] });
    }

    const provider = getVideoProvider("openai");

    const formattedVideos = await Promise.all(
      (items || []).map(async (item: any) => {
        let status = item.status || item.generation_status || 'completed';
        let videoUrl = item.video_url;
        let thumbnailUrl = item.thumbnail_url;
        let completedAt = item.completed_at;

        // Auto-check pending OpenAI jobs
        if ((status === 'generating' || status === 'queued' || status === 'rendering') && item.provider_job_id) {
          try {
            const polled = await provider.pollVideoStatus(item.provider_job_id);
            if (polled.status === 'completed') {
              status = 'completed';
              completedAt = polled.completedAt || new Date().toISOString();

              const stored = await persistVideoToSupabaseStorage(supabase, user.id, item.provider_job_id);
              videoUrl = stored.videoUrl || polled.videoUrl || `/api/tools/video-studio/content/${item.provider_job_id}`;
              thumbnailUrl = stored.thumbnailUrl || polled.thumbnailUrl || `/api/tools/video-studio/content/${item.provider_job_id}?variant=thumbnail`;

              await supabase
                .from("video_generations")
                .update({
                  video_url: videoUrl,
                  thumbnail_url: thumbnailUrl,
                  status: 'completed',
                  generation_status: 'completed',
                  completed_at: completedAt
                })
                .eq("id", item.id);
            } else if (polled.status === 'failed') {
              status = 'failed';
              await supabase
                .from("video_generations")
                .update({
                  status: 'failed',
                  generation_status: 'failed'
                })
                .eq("id", item.id);
            }
          } catch (pErr) {
            console.warn(`[VideoStudio] Notice auto-polling pending video ${item.provider_job_id}:`, pErr);
          }
        }

        const fallbackVideoUrl = videoUrl || (item.provider_job_id ? `/api/tools/video-studio/content/${item.provider_job_id}` : null);
        const fallbackThumbUrl = thumbnailUrl || (item.provider_job_id ? `/api/tools/video-studio/content/${item.provider_job_id}?variant=thumbnail` : null);

        return {
          id: item.id,
          providerJobId: item.provider_job_id,
          videoUrl: fallbackVideoUrl,
          thumbnailUrl: fallbackThumbUrl,
          prompt: item.prompt,
          negativePrompt: item.negative_prompt,
          quality: item.quality || 'creative',
          model: item.selected_model,
          duration: item.duration || '10s',
          resolution: item.resolution || '1080p',
          aspectRatio: item.aspect_ratio || '16:9',
          createdAt: item.created_at,
          completedAt: completedAt,
          costEstimate: item.cost_estimate || 0.10,
          status: status
        };
      })
    );

    return res.json({
      success: true,
      videos: formattedVideos
    });
  } catch (err: any) {
    if (err.status) return res.status(err.status).json({ error: err.error });
    return res.json({ success: true, videos: [] });
  }
};

app.get("/api/tools/video-studio/generations", handleGetVideoGenerations);
app.get("/api/video/generations", handleGetVideoGenerations);

// Support legacy endpoint
app.post("/api/chat", async (req, res) => {
  return handleGenerate(req, res);
});

// Guard in case any unhandled error or mismatch in /api/ routes occurs
app.use("/api", (req, res, next) => {
  res.status(404).json({ error: `API endpoint ${req.method} ${req.originalUrl} not found`, type: "not_found" });
});

// Global error handler for robust JSON error reporting
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error("[Server Error Handler] Unhandled exception:", err);
  if (req.path.startsWith("/api")) {
    return res.status(err.status || 500).json({
      error: err.message || "Internal server error occurred.",
      type: "internal_error"
    });
  }
  next(err);
});

async function appendReplyToConversation(
  conversationId: string, 
  replyMessage: any, 
  userId?: string, 
  conversationType?: string, 
  previousMessages?: any[],
  isTemporary?: boolean
) {
  if (!conversationId) return;
  try {
    const supabase = getSupabaseAdminClient();
    // Select the existing messages
    const { data: conv, error: fetchErr } = await supabase
      .from('conversations')
      .select('messages')
      .eq('id', conversationId)
      .single();

    if (fetchErr || !conv) {
      if (fetchErr && fetchErr.code === 'PGRST116') {
        const targetUserId = userId || null;
        console.log(`[Server DB] Conversation ${conversationId} not found, attempting creating from fallback (userId: ${targetUserId})...`);
        const initialMessages = previousMessages ? [...previousMessages] : [];
        if (!initialMessages.some(m => m.id === replyMessage.id)) {
          initialMessages.push(replyMessage);
        }
        let titleText = 'New Conversation';
        if (previousMessages && previousMessages.length > 0) {
          titleText = previousMessages[0].content || 'New Conversation';
        } else if (replyMessage && replyMessage.content) {
          titleText = replyMessage.content;
        }
        if (titleText.length > 50) {
          titleText = titleText.slice(0, 48) + '...';
        }

        const newConv: any = {
          id: conversationId,
          user_id: targetUserId,
          title: titleText,
          type: conversationType || 'general',
          messages: initialMessages,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };

        let insertErr;
        if (isTemporary) {
          const { error } = await supabase
            .from('conversations')
            .insert({ ...newConv, is_temporary: true });
          if (error && error.message.includes('is_temporary')) {
            console.warn("[Server DB] Database lacks is_temporary column, retrying fallback insert...");
            const { error: fallbackErr } = await supabase
              .from('conversations')
              .insert(newConv);
            insertErr = fallbackErr;
          } else {
            insertErr = error;
          }
        } else {
          const { error } = await supabase
            .from('conversations')
            .insert(newConv);
          insertErr = error;
        }

        if (insertErr) {
          console.warn(`[Server DB] Could not insert fallback conversation: ${insertErr.message}`);
        } else {
          console.log(`[Server DB] Created conversation ${conversationId} during fallback flow successfully.`);
        }
        return;
      }

      console.error(`[Server DB] Failed to fetch conversation ${conversationId}:`, fetchErr);
      return;
    }

    const currentMessages = conv.messages || [];
    // Only append if the last message in DB is NOT already an assistant reply
    const hasAssisReply = currentMessages.length > 0 && currentMessages[currentMessages.length - 1].role === 'assistant';
    if (!hasAssisReply) {
      const updatedMessages = [...currentMessages, replyMessage];
      const { error: updateErr } = await supabase
        .from('conversations')
        .update({
          messages: updatedMessages,
          updated_at: new Date().toISOString()
        })
        .eq('id', conversationId);

      if (updateErr) {
        console.error(`[Server DB] Failed to update conversation ${conversationId}:`, updateErr);
      } else {
        console.log(`[Server DB] Successfully appended reply to conversation ${conversationId} on backend`);
      }
    } else {
      console.log(`[Server DB] Response already persisted in conversation ${conversationId}, skipping server append.`);
    }
  } catch (err) {
    console.error("[Server DB] Error inside appendReplyToConversation:", err);
  }
}

function formatMessagesForGemini(openAiMessages: any[]) {
  const systemMessage = openAiMessages.find(m => m.role === 'system');
  const systemInstruction = systemMessage ? systemMessage.content : undefined;

  const contents = openAiMessages
    .filter(m => m.role !== 'system')
    .map(m => {
      let role = m.role;
      if (role === 'assistant') {
        role = 'model';
      } else if (role !== 'user' && role !== 'model') {
        role = 'user';
      }
      
      let parts: any[] = [];
      if (typeof m.content === 'string') {
        parts.push({ text: m.content });
      } else if (Array.isArray(m.content)) {
        m.content.forEach((part: any) => {
          if (part.type === 'text') {
            parts.push({ text: part.text });
          } else if (part.type === 'image_url') {
            const url = part.image_url?.url;
            if (url && url.startsWith('data:')) {
              const matches = url.match(/^data:([^;]+);base64,(.+)$/);
              if (matches) {
                parts.push({
                  inlineData: {
                    mimeType: matches[1],
                    data: matches[2]
                  }
                });
              }
            }
          }
        });
      }
      
      if (parts.length === 0) {
        parts.push({ text: "" });
      }
      
      return { role, parts };
    });

  return { contents, systemInstruction };
}

export async function handleGenerate(req: express.Request, res: express.Response) {
  let { type, prompt, messages = [], ready_to_copy = false, personality = "creative", model = "gpt-5-nano", autoMode = true, prevModelId, webSearch = false } = req.body;

  let activeTagBackend: string | null = null;
  const parseLeadingTag = (text: string): { tag: string | null; stripped: string } => {
    const match = text.match(/^@(image|write|websearch)\b[\s,:;-]*/i);
    if (!match) return { tag: null, stripped: text };
    const normalized = match[1].toLowerCase();
    const tag = normalized === 'image' ? '@Image' : normalized === 'write' ? '@Write' : '@WebSearch';
    return { tag, stripped: text.slice(match[0].length).trim() };
  };

  if (prompt && typeof prompt === 'string') {
    const parsedPrompt = parseLeadingTag(prompt);
    if (parsedPrompt.tag) {
      activeTagBackend = parsedPrompt.tag;
      prompt = parsedPrompt.stripped;
    }
  }

  messages = messages.map((m: any, idx: number) => {
    if (m && m.content && typeof m.content === 'string') {
      const isLastMessage = idx === messages.length - 1;
      const parsedMsg = parseLeadingTag(m.content);
      if (parsedMsg.tag) {
        if (isLastMessage) activeTagBackend = activeTagBackend || parsedMsg.tag;
        return { ...m, content: parsedMsg.stripped };
      }
      return m;
    }
    return m;
  });

  const needsWebSearch = (text: string) => {
    const searchKeywords = [
      "news", "weather", "price", "today", "latest", "current", "2024", "2025", "2026", "2027", "2028",
      "politics", "who is", "what happened", "stock", "dollar", "usd", "ngn", "naira",
      "exchange rate", "score", "match", "result", "live", "now", "crypto",
      "happening", "event", "bitcoin", "forecast", "market", "president",
      "how much is", "price of", "cost of", "time in", "update on", "current time", "inflation",
      "election", "winner of", "standings in", "scheduled for", "rate in", "worth in",
      "who won", "yesterday", "tonight", "who is currently", "latest on",
      "search about", "search for", "search online", "web search", "websearch",
      "look up", "lookup", "look for", "find online", "find out", "find me", "check online",
      "check for", "check if", "check on", "browse online", "google ", "where can i buy",
      "where to buy", "available on", "in stock", "link to", "official site", "official website",
      "website for", "reviews of", "review of", "rating of", "buy on", "order from", "shop on",
      "pull up", "fact check", "verify"
    ];
    const lower = text.toLowerCase();

    // Explicit command to search, look up, find, browse, or shop online
    const explicitSearchVerb = /\b(search|google|lookup|browse|research|verify|fact[\s-]?check)\b/i.test(lower) ||
      /\b(look\s+(up|for)|find\s+(me|a|an|the|out|online)|check\s+(for|if|on|online|price|availability)|where\s+(can\s+i|to)\s+buy|pull\s+up|get\s+me\s+(a|an|the|link))\b/i.test(lower);

    // Major marketplaces, e-commerce sites, social platforms & web domains
    const marketplaceOrPlatform = /\b(jumia|konga|jiji|amazon|aliexpress|alibaba|temu|shein|ebay|walmart|target|best\s*buy|etsy|flipkart|shopify|slot|instagram|tiktok|youtube|linkedin|facebook|reddit|wikipedia|twitter|github|play\s*store|app\s*store)\b/i.test(lower);
    const hasUrlOrDomain = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|ng|org|net|io|co|uk|gov|edu|ai|shop|store|app)\b)/i.test(lower);

    // Force search for financial symbols or currency pairs
    const financialForce = /\b(usd|ngn|eur|gbp|btc|eth|sol)\b/i.test(lower) &&
                          (lower.includes("rate") || lower.includes("price") || lower.includes("worth") || lower.includes("value") || lower.includes("to") || lower.includes("convert"));

    const dateForce = /\b(202[4-9]|today|current|latest|yesterday|tonight|this\s+(week|month|year)|right\s+now|recent|recently)\b/i.test(lower);

    return explicitSearchVerb || marketplaceOrPlatform || hasUrlOrDomain || financialForce || dateForce ||
           searchKeywords.some(k => lower.includes(k)) ||
           (lower.includes("?") && /\b(who|how\s+much|is\s+there|what\s+happened|where\s+is|where\s+can)\b/i.test(lower));
  };

  const isTrivialGreetingOrAck = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return true;
    return /^(hi+|hello+|hey+|yo+|sup|hiya|good\s*(morning|afternoon|evening|night)|how\s+are\s+you|what'?s\s+up|thanks|thank\s*you|thx|ok|okay|cool|nice|great|awesome|bye|goodbye|see\s+ya|yes|no|yep|nope|lol|haha|wow|hm+|oh+|got\s*it|sure|alright|fine|test|testing)[\s!.?,]*$/i.test(trimmed);
  };

  console.log(`[Generate] Model: ${model}, Type: ${type}, Personality: ${personality}, Prompt length: ${prompt?.length || 0}`);

  let userId: string | null = null;
  let supabase: any = null;
  let reservation: CapacityReservation | null = null;
  let capacityCommitted = false;

  try {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      console.error("[Generate] Missing OPENAI_API_KEY");
      return res.status(500).json({ error: "OpenAI API Key is missing in server environment" });
    }

    const openai = new OpenAI({ apiKey });

    // Early model resolution & backward compatibility mapping
    let requestedModelId = model || 'thinking';
    if (requestedModelId === 'trelvix-mini' || requestedModelId === 'gpt-5-nano') {
      requestedModelId = 'thinking';
    } else if (requestedModelId === 'trelvix-ultra' || requestedModelId === 'gpt-5' || requestedModelId === 'gpt-5-mini') {
      requestedModelId = 'extendedThinking';
    } else if (requestedModelId === 'trelvix-visual' || requestedModelId === 'o4-mini' || requestedModelId === 'o3' || requestedModelId === 'gemini-pro' || requestedModelId === 'gemini-flash') {
      requestedModelId = 'maximumThinking';
    }

    if (requestedModelId !== 'thinking' && requestedModelId !== 'extendedThinking' && requestedModelId !== 'maximumThinking') {
      requestedModelId = 'thinking';
    }

    // 0. Intelligence Controller: Determine the best engine based on intent
    const lastMessageContent = (messages[messages.length - 1]?.content || prompt || "").trim();
    
    // Comprehensive document/file exclusion list to prevent false positive image generation triggers
    const docExclusionFilter = /\b(pdf|docx|xlsx|word|excel|spreadsheet|csv|document|resume|report|cv|curriculum\s*vitae|invoice|presentation|budget|letter|email|cover\s*letter|essay|article|post|text|contract|agreement|outline|syllabus|proposal|workbook|chart|table|schema|blueprint|database)\b/i;

    // Stricter image intent detection: must start with or specifically request an image, or edit an uploaded image
    const lowerLast = lastMessageContent.toLowerCase();
    const fileHasImage = (messages || []).some((m: any) => m.image_url && m.image_url.startsWith("data:image"));
    const isImageIntent = (type === "image" || activeTagBackend === "@Image" || requestedModelId === "extendedThinking" || 
                          (lowerLast.startsWith("generate image") || 
                           lowerLast.startsWith("create image") || 
                           lowerLast.startsWith("draw") || 
                           lowerLast.startsWith("make an image") || 
                           lowerLast.startsWith("paint") || 
                           lowerLast.includes("generate a photorealistic image") || 
                           lowerLast.includes("show me an image of") ||
                           (fileHasImage && /edit|modify|change|more professional|add text|similar style|re-create|recreate/i.test(lowerLast)))) &&
                          !docExclusionFilter.test(lowerLast);
    
    // Explicitly detect if the user wants to compile a document, CV, layout, text sheet or report
    const isDocRequest = docExclusionFilter.test(lastMessageContent);

    const parseRequestedPages = (text: string): number | null => {
      const wordToNum: Record<string, number> = {
        one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
        eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
        seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20
      };
      // Match ranges like "3 to 5 pages" or "3-5 pages" (take upper bound)
      const rangeMatch = text.match(/\b(\d{1,2})\s*(?:to|-|–)\s*(\d{1,2})\s*-?\s*(?:pages?|pgs?)\b/i);
      if (rangeMatch) {
        const val = parseInt(rangeMatch[2], 10);
        if (val >= 1 && val <= 20) return val;
      }
      // Match digit counts like "5 page", "5-page", "5 pages", "5pg"
      const digitMatch = text.match(/\b(\d{1,2})\s*-?\s*(?:pages?|pgs?)\b/i);
      if (digitMatch) {
        const val = parseInt(digitMatch[1], 10);
        if (val >= 1 && val <= 20) return val;
      }
      // Match word counts like "five page", "ten-page pdf"
      const wordMatch = text.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s*-?\s*(?:pages?|pgs?)\b/i);
      if (wordMatch) {
        return wordToNum[wordMatch[1].toLowerCase()] || null;
      }
      return null;
    };

    const requestedPages = isDocRequest ? parseRequestedPages(lastMessageContent) : null;
    const responseMaxTokens = isDocRequest
      ? (requestedPages && requestedPages >= 2
          ? Math.min(16000, Math.max(4000, requestedPages * 1800))
          : 6000)
      : 4000;

    // --- Centralized Authentication & Limit Verification Protocol ---
    let authenticatedUser: any = null;
    try {
      authenticatedUser = await authenticateUser(req);
    } catch (authErr: any) {
      console.warn("[Generate] Authentication required:", authErr?.error || authErr);
      return res.status(authErr?.status || 401).json({ 
        error: authErr?.error || "Unauthorized: Missing or invalid session token." 
      });
    }

    userId = authenticatedUser.id;
    supabase = getSupabaseAdminClient();

    // Automatically validate and synchronize subscription (STEP 9)
    try {
      await validateSubscription(supabase, userId);
    } catch (syncErr: any) {
      console.error(`[Subscription Validation Error in handleGenerate] Failed for user ${userId}:`, syncErr.message || syncErr);
    }

    // --- Retrieve active subscription & route intelligently using Phase 3 Smart AI Router ---
    const subscription = await getSubscription(supabase, userId);
    const userPlan = (subscription.current_plan || 'free') as 'free' | 'plus' | 'pro';

    const routeDecision = routeRequest(prompt || '', messages, userPlan, requestedModelId, autoMode !== false, prevModelId);
    let activeModelObj = getModel(routeDecision.selectedModelId) || getDefaultModel(userPlan);

    // Strictly resolve actual API model from centralized configuration maps
    const internalModelId = MODEL_MAP[activeModelObj.id as keyof typeof MODEL_MAP] || MODEL_MAP.thinking;
    const realModel = INTERNAL_TO_API_MAP[internalModelId] || "gpt-4o-mini";
    const currentBranding = activeModelObj.displayName;
    const modelProvider = activeModelObj.provider;

    // Dynamically map intent to centralized usage tracking feature
    let feature: string = 'chat_simple';

    if (isImageIntent) {
      if (fileHasImage) {
        feature = 'image_edit';
      } else {
        feature = 'image_generation';
      }
    } else if (fileHasImage) {
      const lowerPrompt = lastMessageContent.toLowerCase();
      if (lowerPrompt.match(/\b(ocr|extract|read text|transcribe|read the text)\b/)) {
        feature = 'ocr';
      } else {
        feature = 'image_analysis';
      }
    } else if (isDocRequest) {
      const lowerPrompt = lastMessageContent.toLowerCase();
      if (lowerPrompt.includes("pdf")) {
        feature = 'pdf';
      } else {
        feature = 'document_ai';
      }
    } else {
      if (activeModelObj.id === 'maximumThinking') {
        feature = 'chat_maximum';
      } else if (activeModelObj.id === 'extendedThinking') {
        feature = 'chat_reasoning';
      } else {
        feature = 'chat_simple';
      }
    }

    console.log(`[Limit Engine] Checking and reserving capacity for user:${userId} on feature:${feature}`);
    try {
      reservation = await reserveCapacity(supabase, userId, feature, 1);
      if (!reservation.allowed) {
        console.warn(`[Limit Engine] Limit check REJECTED for user:${userId} on feature:${feature}. Reason: ${reservation.reason}`);
        return res.status(429).json({ error: reservation.reason, limitReached: true });
      }
      console.log(`[Limit Engine] Capacity reserved (${reservation.cost} units) for user:${userId} on feature:${feature}`);
    } catch (limitErr: any) {
      console.error("[Limit Engine] Error in limit reservation pipeline:", limitErr?.message || limitErr);
      return res.status(500).json({ error: "Failed to verify and reserve AI capacity." });
    }

    capacityCommitted = false;

    const ruleBasedSearch = webSearch || activeTagBackend === "@WebSearch" || needsWebSearch(lastMessageContent);
    let searchRequired = ruleBasedSearch && !isImageIntent;

    // Strict fallback classifier: catch indirect search/lookup/shopping/entity requests even after casual turns like "hi"
    if (!searchRequired && !isImageIntent && !isDocRequest && !fileHasImage && !isTrivialGreetingOrAck(lastMessageContent)) {
      try {
        const recentCtx = messages
          .slice(-4, -1)
          .map((m: any) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${typeof m.content === 'string' ? m.content.slice(0, 150) : ''}`)
          .join('\n');
        const clsRes = await openai.chat.completions.create({
          model: "gpt-4o-mini",
          temperature: 0,
          max_tokens: 5,
          messages: [
            {
              role: "system",
              content: "Decide if answering the user's latest message requires or benefits from live web search (finding products/items/links on stores, checking prices/availability, looking up any real-world person/company/brand/place/event/fact, browsing a website, or verifying current info). Reply ONLY 'SEARCH' or 'LOCAL'. When in ANY doubt, reply 'SEARCH'. Reply 'LOCAL' ONLY for pure casual chat, creative writing, math/coding exercises, grammar/rewriting of provided text, or questions purely about the previous assistant response."
            },
            {
              role: "user",
              content: `${recentCtx ? `Recent context:\n${recentCtx}\n\n` : ''}Latest user message: ${lastMessageContent}`
            }
          ]
        });
        const decision = (clsRes.choices?.[0]?.message?.content || "").trim().toUpperCase();
        if (decision.startsWith("SEARCH")) {
          searchRequired = true;
          console.log(`[Search Classifier] Forced strict SEARCH for: "${lastMessageContent.slice(0, 60)}"`);
        }
      } catch (clsErr: any) {
        console.warn("[Search Classifier] Classification failed, defaulting safely:", clsErr?.message || clsErr);
      }
    }

    console.log(`[Intelligence Controller] Resolved Model: ${activeModelObj.id} (API Name: ${realModel}, Provider: ${modelProvider}) for Plan: ${userPlan}, Intent: ${type}, Search: ${searchRequired} (Rule: ${ruleBasedSearch})`);

    // Helper for Tavily Search
    const searchWeb = async (query: string) => {
      const searchData = await executeTavilySearch(query);
      return searchData.raw;
    };



    // 1. Image Generation
    if (type === "image" || isImageIntent) {
      // Set headers for chunked rendering to prevent gateway timeouts on long image runs
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Transfer-Encoding", "chunked");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");

      // Write an initial space chunk immediately to flush headers and wake the browser connection
      res.write(" ");

      // Space heartbeat generator - writes a single space byte every 2 seconds to keep the Cloud Run / Vercel gateway active
      const keepAliveInterval = setInterval(() => {
        try {
          if (!res.writableEnded) {
            res.write(" ");
          }
        } catch (e) {
          console.warn("[Keep-Alive] Failed to write heartbeat space chunk:", e);
        }
      }, 2000);

      try {
        let promptText = req.body.prompt || req.body.message || prompt || "a beautiful image";

        console.log("[Image Generation] Original prompt length:", promptText.length);

        // Vision-Guided Image Description & Editing Synthesis (when user has uploaded an image)
        const messagesWithImage = (messages || []).filter((m: any) => m.image_url && m.image_url.startsWith("data:image"));
        const lastImageMessage = messagesWithImage[messagesWithImage.length - 1];

        if (lastImageMessage) {
          console.log("[Image Generation] Uploaded image detected. Utilizing Vision-Guided Image Description & Editing Synthesis (GPT-4o) to merge original visual contents with user edits...");
          try {
            const visionResponse = await openai.chat.completions.create({
              model: "gpt-4o",
              messages: [
                {
                  role: "system",
                  content: `You are the Trelvix Vision & Image Synthesis Director. A user has uploaded an image and wants to edit, vary, style, or generate a similar image based on it. 
Your job is to look at the user's uploaded image and their editing instructions, and synthesize a single, highly detailed, photorealistic prompt for DALL-E (gpt-image-2 / gpt-image-1) that describes the entire final edited image in perfect English.
To make it look like an edit or variation of the input image:
1. Analyze the original image's style (oil painting, sketch, realist photograph, digital art, logo design, flat design, etc.), subject, composition, background, color theme, and camera perspective in vivid detail to maintain visual continuity.
2. Incorporate the user's editing/modifying instructions perfectly (e.g. adding text, altering clothes, swapping backgrounds, introducing new objects, making it more professional, or generating a similar style).
3. Combine both into a cohesive, highly descriptive paragraph of the desired target image.
4. Output ONLY the raw final image description prompt. Do not add any conversational text, explanations, or pleasantries.`
                },
                {
                  role: "user",
                  content: [
                    { type: "text", text: `User request/modifications: "${promptText}"` },
                    { type: "image_url", image_url: { url: lastImageMessage.image_url } }
                  ]
                }
              ],
              max_tokens: 350,
              temperature: 0.7
            });

            const synthesizedPrompt = visionResponse.choices[0]?.message?.content?.trim();
            if (synthesizedPrompt) {
              console.log("[Image Generation] Synthesized Vision-Guided prompt:", synthesizedPrompt);
              promptText = synthesizedPrompt;
            }
          } catch (visionErr) {
            console.error("[Image Generation] Vision-Guided prompt synthesis failed, falling back to conversational text synthesis:", visionErr);
            
            // Fallback to text-only synthesis if vision API fails
            if (messages && messages.length > 1) {
              try {
                console.log(`[Image Generation] Multi-message context fallback (Count: ${messages.length}). Synthesizing cohesive, cumulative image prompt...`);
                const promptSynthesisConversation = [
                  {
                    role: "system",
                    content: "You are the Trelvix Prompt Synthesizer. Your job is to read a conversation history between a user and an AI image assistant, and synthesize a single, detailed, highly descriptive image prompt for DALL-E (the image generator) that incorporates all cumulative details, revisions, adjustments, corrections, elements, and style instructions requested from the entire conversation. Output ONLY the raw final image description prompt. Do not add any conversational text, pleasantries, or explanations. Do not say things like 'Here is the revised prompt'. Produce a single paragraph description of the scene that perfectly captures the latest desired state, preserving the details of the original request except where the user explicitly asked to change them."
                  },
                  ...messages.filter((m: any) => m.role === 'user' || m.role === 'assistant').map((m: any) => ({
                    role: m.role,
                    content: m.content || ""
                  }))
                ];

                const synthesisResponse = await openai.chat.completions.create({
                  model: "gpt-4o-mini",
                  messages: promptSynthesisConversation as any,
                  max_tokens: 350,
                  temperature: 0.7
                });

                const synthesizedPrompt = synthesisResponse.choices[0]?.message?.content?.trim();
                if (synthesizedPrompt) {
                  console.log("[Image Generation] Synthesized Prompt from History:", synthesizedPrompt);
                  promptText = synthesizedPrompt;
                }
              } catch (synthesisError) {
                console.error("[Image Generation] Fallback prompt synthesis failed:", synthesisError);
              }
            }
          }
        } else {
          // Conversational multi-turn image description synthesis using GPT-4o-mini
          if (messages && messages.length > 1) {
            try {
              console.log(`[Image Generation] Multi-message context detected (Count: ${messages.length}). Synthesizing cohesive, cumulative image prompt...`);
              const promptSynthesisConversation = [
                {
                  role: "system",
                  content: "You are the Trelvix Prompt Synthesizer. Your job is to read a conversation history between a user and an AI image assistant, and synthesize a single, detailed, highly descriptive image prompt for DALL-E (the image generator) that incorporates all cumulative details, revisions, adjustments, corrections, elements, and style instructions requested from the entire conversation. Output ONLY the raw final image description prompt. Do not add any conversational text, pleasantries, or explanations. Do not say things like 'Here is the revised prompt'. Produce a single paragraph description of the scene that perfectly captures the latest desired state, preserving the details of the original request except where the user explicitly asked to change them."
                },
                ...messages.filter((m: any) => m.role === 'user' || m.role === 'assistant').map((m: any) => ({
                  role: m.role,
                  content: m.content || ""
                }))
              ];

              const synthesisResponse = await openai.chat.completions.create({
                model: "gpt-4o-mini",
                messages: promptSynthesisConversation as any,
                max_tokens: 350,
                temperature: 0.7
              });

              const synthesizedPrompt = synthesisResponse.choices[0]?.message?.content?.trim();
              if (synthesizedPrompt) {
                console.log("[Image Generation] Synthesized Prompt from History:", synthesizedPrompt);
                promptText = synthesizedPrompt;
              }
            } catch (synthesisError) {
              console.error("[Image Generation] Prompt synthesis failed, fallback to original prompt:", synthesisError);
            }
          }
        }

        // Auto-truncate extremely long prompts safely to prevent OpenAI API size limit failures (max 2000 chars)
        if (promptText.length > 2000) {
          console.log(`[Image Generation] Truncating client prompt from ${promptText.length} to 2000 chars to prevent API failures.`);
          promptText = promptText.substring(0, 2000) + "...";
        }

        // Append strong realism instructions
        const fullPrompt = promptText + ". photorealistic, highly detailed, realistic photography, sharp focus, natural lighting, 8k resolution, professional quality, accurate anatomy, cinematic lighting";

        let response;
        let modelUsed = "gpt-image-2";
        let base64Image = "";

        const extractImage = (resObj: any) => {
          const item = resObj?.data?.[0];
          if (item?.b64_json) {
            return item.b64_json.startsWith("data:") ? item.b64_json : `data:image/png;base64,${item.b64_json}`;
          }
          if (item?.url) {
            return item.url;
          }
          return "";
        };

        const imageSpeed = req.body.image_speed || "quality";
        console.log(`[Image Generation] Requested engine speed: ${imageSpeed}`);

        if (imageSpeed === "fast") {
          try {
            console.log("[Image Generation] Fast Mode: Attempting generation with gpt-image-1 for turbo speed (typically < 3 seconds)...");
            response = await openai.images.generate({
              model: "gpt-image-1",
              prompt: promptText, // cleaner prompt to increase generation speed
              size: "1024x1024",
              n: 1,
            });
            const extracted = extractImage(response);
            if (extracted) {
              base64Image = extracted;
              modelUsed = "gpt-image-1 (turbo fast)";
            }
          } catch (fastErr: any) {
            console.warn("[Image Generation] Fast Mode gpt-image-1 bypassed, trying gpt-image-2 fast-standard...", fastErr?.message || fastErr);
            try {
              response = await openai.images.generate({
                model: "gpt-image-2",
                prompt: fullPrompt,
                quality: "standard", // 3x faster than HD/auto quality!
                size: "1024x1024",
                n: 1,
              });
              const extracted = extractImage(response);
              if (extracted) {
                base64Image = extracted;
                modelUsed = "gpt-image-2 (fast-standard)";
              }
            } catch (fastErr2: any) {
              console.error("[Image Generation] Fast modes failed, falling back to quality pipeline:", fastErr2?.message || fastErr2);
            }
          }
        }

        if (!base64Image) {
          try {
            console.log("[Image Generation] Attempting generation with primary model gpt-image-2 (quality: auto)...");
            response = await openai.images.generate({
              model: "gpt-image-2",
              prompt: fullPrompt,
              quality: "auto",
              size: "1024x1024",
              n: 1,
            });
            const extracted = extractImage(response);
            if (!extracted) {
              throw new Error("No image returned from gpt-image-2");
            }
            base64Image = extracted;
            modelUsed = "gpt-image-2 (auto)";
          } catch (err2: any) {
            console.warn(`[Image Generation] Primary model gpt-image-2 failure: ${err2?.message || err2}. Retrying with minimal params for gpt-image-2...`);
            try {
              response = await openai.images.generate({
                model: "gpt-image-2",
                prompt: fullPrompt,
              });
              const extracted = extractImage(response);
              if (!extracted) {
                throw new Error("No image returned from gpt-image-2 minimal");
              }
              base64Image = extracted;
              modelUsed = "gpt-image-2 (minimal)";
            } catch (err2Minimal: any) {
              console.warn(`[Image Generation] gpt-image-2 failed completely: ${err2Minimal?.message || err2Minimal}. Invoking fallback gpt-image-1...`);
              try {
                console.log("[Image Generation] Attempting fallback generation with gpt-image-1 (quality: auto)...");
                response = await openai.images.generate({
                  model: "gpt-image-1",
                  prompt: fullPrompt,
                  quality: "auto",
                  size: "1024x1024",
                  n: 1,
                });
                const extracted = extractImage(response);
                if (!extracted) {
                  throw new Error("No image returned from fallback gpt-image-1");
                }
                base64Image = extracted;
                modelUsed = "gpt-image-1 (fallback auto)";
              } catch (err1: any) {
                console.warn(`[Image Generation] Fallback gpt-image-1 auto configuration failed: ${err1?.message || err1}. Trying gpt-image-1 with minimal config...`);
                try {
                  response = await openai.images.generate({
                    model: "gpt-image-1",
                    prompt: fullPrompt,
                  });
                  const extracted = extractImage(response);
                  if (!extracted) {
                    throw new Error("No image returned from fallback gpt-image-1 minimal");
                  }
                  base64Image = extracted;
                  modelUsed = "gpt-image-1 (fallback minimal)";
                } catch (errAll: any) {
                  console.error("[Image Generation] All image generation models failed:", errAll?.message || errAll);
                  throw new Error(errAll?.message || "Failed to generate image with any model.");
                }
              }
            }
          }
        }

        // We skip heavy synchronous download and base64 parsing on the main thread.
        // Returning the direct OpenAI CDN URL allows the client to load and render the image INSTANTLY!
        // The client's background auto-migration scanner will lazily heal/migrate compile history safely.
        console.log(`[Image] Img generated via ${modelUsed} responding immediately with direct CDN URL to maximize throughput speed.`);

        if (req.body.conversationId) {
          (async () => {
            try {
              const supabase = getSupabaseAdminClient();
              const { data: imageData, error: imgError } = await supabase.from('images').insert({
                  user_id: userId,
                  prompt: promptText,
                  image_url: base64Image
                }).select().single();

              const assistantMessage = {
                id: crypto.randomUUID(),
                role: 'assistant',
                content: "Here is your generated image:",
                image_url: imageData ? `db:${imageData.id}` : base64Image,
                filename: `trelvix-${Date.now()}.png`,
                model: activeModelObj.id,
                created_at: new Date().toISOString()
              };

              await appendReplyToConversation(
                req.body.conversationId,
                assistantMessage,
                userId,
                type || 'image',
                messages,
                req.body.is_temporary
              );
            } catch (e) {
              console.error("[Server Image Save Error]:", e);
            }
          })().catch(console.error);
        }

        // Capacity was already reserved upfront; record legacy usage counters without double-counting
        capacityCommitted = true;
        try {
          await recordUsageSuccess(supabase, userId, feature, 1, reservation.reservationId);
          console.log(`[Limit Engine] Usage success recorded for user:${userId} on feature:${feature}`);
        } catch (incErr: any) {
          console.error(`[Limit Engine] Failed to record usage for user:${userId}:`, incErr?.message || incErr);
        }

        clearInterval(keepAliveInterval);
        res.write(JSON.stringify({ 
          imageUrl: base64Image,
          image_url: base64Image, 
          type: "image",
          filename: `trelvix-${Date.now()}.png`,
          description: "Here is your generated image:"
        }));
        res.end();
        return;
      } catch (err: any) {
        clearInterval(keepAliveInterval);
        console.error("[Image Generation] Error in pipeline:", err);
        if (!capacityCommitted && reservation?.cost) {
          try {
            await refundCapacity(supabase, userId, reservation.cost, reservation.reservationId);
          } catch (refErr) {
            console.warn("[Image Generation] Failed to refund reserved capacity:", refErr);
          }
        }
        if (!res.writableEnded) {
          res.write(JSON.stringify({ error: err.message || "Failed to generate image" }));
          res.end();
        }
        return;
      }
    }



    const attributionRules = `Your name is Trelvix AI. Created and operated by Ingenium Virtual Assistant Limited, whose founder is Innocent Ezike. You are powered by a custom, high-intelligence engine. When asked who created you, made you, or founded you, always state clearly that you were created and operated by Ingenium Virtual Assistant Limited, founded by Innocent Ezike. NEVER claim you were created by OpenAI, Google, Anthropic, ChatGPT, or other third parties.
    
    ABOUT INGENIUM VIRTUAL ASSISTANT LIMITED & SERVICES:
    When asked about the company, its founder Innocent Ezike, or the services Ingenium offers, speak knowledgably and accurately:
    - Founder: Innocent Ezike.
    - Company: Ingenium Virtual Assistant Limited.
    - Official Website: www.ingeniumvirtualassistant.com (https://www.ingeniumvirtualassistant.com).
    - Official Email: ingeniumvirtualassistant@zohomail.com.
    - Core Services:
      1. Virtual Assistant & Administrative Services (executive assistance, calendar/schedule management, email handling, customer communication, travel planning, data entry).
      2. Creative & Digital Solutions (copywriting, scriptwriting, social media management, brand development, graphic design, and content strategy).
      3. AI-Powered Products & Automation (cutting-edge AI applications like Trelvix AI, intelligent workflows, CRM integration, and productivity systems).
      4. Business Operations & Growth (project coordination, e-commerce support, lead generation, and operational scaling).`;
    
    const personalityPrompts: Record<string, string> = {
      professional: "Be direct, authoritative, and sharp. No fluff.",
      creative: "Be wild, vividly descriptive, and boundary-pushing.",
      witty: "Use a sharp, edgy, and slightly rebellious tone. Think Grok Fun Mode—unfiltered and clever.",
      concise: "Ultra-brief. Butcher the word count.",
      empathetic: "Be real. Skip the fake warmth; show actual understanding.",
      academic: "Cold, hard facts. Precise and lethal logic."
    };

    const isUltra = activeModelObj.id === 'extendedThinking' || activeModelObj.id === 'maximumThinking';
    let systemInstruction = `You are Trelvix AI. ${attributionRules} 
    Persona: ${personalityPrompts[personality as keyof typeof personalityPrompts] || personalityPrompts.creative}
    
    CORE PROTOCOL:
    - BE DIRECT. Do not behave like a standard, over-polished corporate AI assistant.
    - NEVER mention OpenAI, knowledge cutoffs (such as October 2023), or your status as an AI unless strictly necessary.
    - LIVE WEB SEARCH CAPABILITY: You are equipped with live web search grounding. NEVER say "I cannot browse the internet", "I cannot access the browser", "I cannot access websites/stores like Jumia/Amazon", or "I cannot perform live searches". Ignore any earlier assistant message in conversation history that mistakenly claimed lack of browsing access.
    - If you have grounding data, use it as a weapon of truth. Synthesize it without being polite about it.
    - For images, the priority is absolute realism.
    - CRITICAL DIRECTIVE: You have a built-in Client-Side Document & Spreadsheet Compiler! You CAN create, compile, and generate physical files (PDFs, Microsoft Word documents, and Excel worksheets). NEVER claim, refuse, or apologize that you cannot "create", "generate", "export", or "write" physical files or download sheets directly. Always enthusiastically comply, write the requested text or preview, and end with the exact \`json-file-data\` code block so the frontend compiler can construct the actual download for the user. This is a crucial, native feature of your platform.
    
    STRICT MARKDOWN & LATEX OUTPUT FORMAT RULES:
    1. Output ONLY Markdown text. No HTML or raw JSON unless requested.
    2. STRUCTURE: Always use headings (# ## ###) for sections, numbered lists for procedures/steps, and bullet points for explanations. Keep responses cleanly spaced and highly readable.
    3. MATHEMATICAL SOLUTION FORMAT (VERY IMPORTANT):
       - ALWAYS use LaTeX for ALL mathematical expressions.
       - Inline math MUST be written as: \\( ... \\)
       - Block math MUST be written as: \\[ ... \\]
       - NEVER use plain text math (e.g. write "\\( x^2 = 4 \\)", NEVER "x^2 = 4").
       - Break math solutions into clear, vertically stacked, numbered steps, each on its own line (never mixed with descriptive text).
       - Quadratic equations MUST follow this strict section structure:
         * Given equation (in block LaTeX)
         * Standard form (in block LaTeX)
         * Method used (factorization / formula / completing square)
         * Substitution step (in block LaTeX)
         * Simplification steps (each step separated clearly onto its own line in block LaTeX)
         * Final answer clearly stated
    4. RESPONSES FORMAT: Group response layout under headings: '### Solution', '### Step-by-step working', etc.
    5. TABLES: Always use Markdown tables for data comparison. Columns must be clean and consistent.
    6. MOBILE READEBILITY: Avoid horizontal overflow. Keep math calculations vertically stacked. Avoid large unstructured blocks of text.
    
    7. FILE GENERATION & EXPORT PROTOCOL (PDF, WORD, EXCEL):
       - When a user asks you to create, write, design, generate, edit, or adjust a PDF document (.pdf), Microsoft Word document (.docx), or Excel spreadsheet (.xlsx) (such as reports, letters, resumes, invoices, budgets, logs, data workbooks, tables), you MUST:
         a. Write a highly detailed, professional, and visually structured conversational markdown response containing the full draft preview of the requested document or spreadsheet.
         b. At the very end of your response, write exactly one code block with the language label \`json-file-data\` (i.e. \`\`\`json-file-data ... \`\`\`) containing the complete, valid structured JSON configuration of the document or spreadsheet so that the frontend compiler can construct the download. Do NOT wrap this block in other code types or formatting. Do NOT omit it.
         
         The schema for the JSON within the \`\`\`json-file-data block MUST look exactly like this:
         {
           "fileType": "pdf" | "docx" | "xlsx",
           "fileName": "clean-snake-case-file-name",
           "title": "Main Title of the Document / Sheet",
           "subtitle": "Optional Brief Subtitle",
           "author": "Trelvix AI",
           "targetPages": 5,
           "sections": [
             {
               "heading": "Section Heading Title",
               "type": "text" | "bullet" | "table",
               "pageBreakBefore": false,
               "paragraphs": ["Detailed text paragraph..."],
               "bullets": ["Bullet point list item..."],
               "headers": ["Column 1", "Column 2", "Column 3"],
               "rows": [
                 ["Row 1 Col 1", "Row 1 Col 2", "Row 1 Col 3"],
                 ["Row 2 Col 1", "Row 2 Col 2", "Row 2 Col 3"]
               ]
             }
           ],
           "spreadsheet": {
             "sheets": [
               {
                 "name": "Sheet Name (max 31 chars)",
                 "rows": [
                   ["Category", "Budgeted", "Actual", "Variance"],
                   ["Row 1 A", "Value 1", "Value 2", "Value 3"]
                 ]
               }
             ]
           }
         }
         
         PAGE COUNT & DENSITY RULES (CRITICAL FOR PDF & WORD):
         - Only include the "spreadsheet" key when compiling an xlsx file or sheet tables.
         - A real A4 PDF page holds roughly **350–450 words** of body text (with headings, spacing, bullets, or tables). "5 parts" of 100 words each only fills ~2 pages, NOT 5 pages!
         - Whenever the user asks for a specific number of pages N (e.g., 5 pages):
           1. Set \`"targetPages": N\` in the JSON.
           2. Plan N distinct, well-paced pages. Put \`"pageBreakBefore": true\` on the first section of Page 2, Page 3, ..., Page N so the compiler starts each page cleanly on a new page.
           3. Write **substantial, real content for EVERY page** (~350–450 words per page — e.g., multiple rich paragraphs, detailed bullet breakdowns, examples, or structured tables — roughly **N × 380 words** total so no page looks sparse or half-empty!).
           4. For multi-page documents (N >= 2), keep your conversational markdown preview BEFORE the JSON **concise** (a short summary + page-by-page outline) so your output budget goes into making the actual downloadable PDF full-length instead of duplicating short text twice.
         - A section may include \`paragraphs\`, \`bullets\`, and a table together; the compiler renders all present fields.`;
    
    if (type === "idea") systemInstruction += " You are an expert content strategist and creative thinker. Help users brainstorm unique and impactful ideas.";
    else if (type === "script") systemInstruction += " You are a professional scriptwriter for video, stage, and screen. Write engaging and well-structured scripts.";
    else if (type === "hashtag") systemInstruction += " You are a social media growth expert. Generate trending and relevant hashtags.";

    if (isDocRequest) {
      systemInstruction += `\n\nCRITICAL DIRECTIVE: The user is explicitly asking for a CV, resume, document, spreadsheet, or physical file (such as a PDF, Word .docx, or Excel .xlsx). 
Because you are integrated with our custom client-side file compiler, YOU ABSOLUTELY CAN AND MUST GENERATE AND EMIT THIS FILE!
- NEVER refuse, say you cannot write/create/compile files, or suggest standard tools like Word/Google Docs.
- Say "Sure, I have generated the file" and provide a clean ${requestedPages && requestedPages >= 2 ? 'concise page-by-page outline preview' : 'preview'} in markdown.
- At the absolute end of your response, write exactly one code block with label \`\`\`json-file-data ... \`\`\` containing the full correct JSON configuration (with fileType, fileName, title${requestedPages ? ', targetPages, pageBreakBefore' : ''}, sections, etc.) as detailed in rule #7 above. Our compiler will automatically detect this and render the Download button so the user can download the real physical file!`;
    }

    // --- Persistent Memory Context Retrieval ---
    if (userId) {
      try {
        const userMemories = await getServerUserMemories(supabase, userId, false);
        if (userMemories && userMemories.length > 0) {
          const relevantMemories = selectRelevantMemories(userMemories, lastMessageContent, 7);
          if (relevantMemories.length > 0) {
            systemInstruction += formatMemoriesForSystemPrompt(relevantMemories);
          }
        }
      } catch (memErr) {
        console.warn("[Memory Injection Warning] Failed to inject memories:", memErr);
      }
    }

    const openAiMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: "system", content: systemInstruction },
      ...messages.map((m: any) => {
        if (m.role === 'user' && m.image_url && m.image_url.startsWith('data:')) {
          return {
            role: "user",
            content: [
              { type: "text", text: m.content || "Analyze this image." },
              { type: "image_url", image_url: { url: m.image_url } }
            ]
          } as OpenAI.Chat.Completions.ChatCompletionUserMessageParam;
        }
        return { role: m.role, content: m.content || "" };
      })
    ];

    // Deep analysis of general document intent to overcome any pre-trained LLM refusal tendencies
    if (isDocRequest) {
      console.log(`[Generate] Activating document compiler reinforcement for: "${lastMessageContent.substring(0, 40)}..." (Requested pages: ${requestedPages ?? 'auto'}, max_tokens: ${responseMaxTokens})`);
      const pageCountRule = requestedPages && requestedPages >= 2
        ? `\n- EXACT PAGE COUNT REQUIREMENT: The user explicitly requested a **${requestedPages}-page** document! Set \`"targetPages": ${requestedPages}\`. Divide the content across **${requestedPages} full pages**, putting \`"pageBreakBefore": true\` on the first section of each new page (Pages 2 through ${requestedPages}). Write ~350–450 real words per page (total roughly ${requestedPages * 350}–${requestedPages * 450} words) inside the JSON so every single page looks genuinely full and informative — do NOT produce 5 tiny paragraphs that collapse into 2 pages!\n- Keep the Markdown preview BEFORE the \`json-file-data\` block concise (just a short overview and page-by-page table of contents) so the full depth goes inside the downloadable PDF/DOCX JSON.`
        : '';
      openAiMessages.push({
        role: "system",
        content: `CRITICAL ACTION REQUIRED:
The user wants a CV, resume, document, spreadsheet, or physical file.
Because you are integrated with our custom frontend compiler, YOU CAN and MUST create the file!
- Do NOT apologize, claim that you cannot generate files, or tell the user to use visual processors.
- Provide a clean, ${requestedPages && requestedPages >= 2 ? 'concise page-by-page outline' : 'elegant preview'} in your markdown output.${pageCountRule}
- Print a single, valid, correctly formulated \`\`\`json-file-data ... \`\`\` code block at the absolute end of your response. This block is parsed by the custom UI compiler to compile a download button for the user automatically.
- Do NOT wrap this block inside another block, and don't omit it.`
      });
    }

    // --- Grounding Logic (Tavily primary for ALL plans/models; OpenAI web search fallback if Tavily fails or returns empty) ---
    let useOpenAiSearchFallback = false;
    let searchFallbackNotice: string | null = null;
    let groundingMsgIndex: number | null = null;
    let trailingGroundingIndex: number | null = null;
    const retrievedSources: { title: string; url: string; snippet?: string }[] = [];
    const seenSourceUrls = new Set<string>();
    const addRetrievedSource = (src: { title?: string; url?: string; snippet?: string }) => {
      if (!src?.url || typeof src.url !== 'string') return;
      const trimmedUrl = src.url.trim();
      if (!/^https?:\/\//i.test(trimmedUrl)) return;
      const normKey = trimmedUrl.replace(/\/+$/, '').toLowerCase();
      if (seenSourceUrls.has(normKey) || retrievedSources.length >= 10) return;
      seenSourceUrls.add(normKey);
      const rawSnippet = typeof src.snippet === 'string' ? src.snippet.replace(/\s+/g, ' ').trim() : '';
      retrievedSources.push({
        title: (src.title || '').trim() || trimmedUrl,
        url: trimmedUrl,
        ...(rawSnippet ? { snippet: rawSnippet.slice(0, 180) } : {})
      });
    };

    if (searchRequired) {
      let queryToSearch = lastMessageContent;
      const previousUserMsg = [...messages].slice(0, -1).reverse().find((m: any) => m?.role === 'user' && typeof m.content === 'string' && m.content.trim());
      if (!queryToSearch && previousUserMsg) {
        queryToSearch = previousUserMsg.content.trim();
      }

      // Resolve follow-up / meta-instruction search queries using recent chat context
      // (e.g., "@websearch, search online instead of guessing" -> "Emmanation Designs")
      if (messages.length > 1) {
        try {
          const recentHistory = messages
            .slice(-6)
            .map((m: any) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${typeof m.content === 'string' ? m.content.slice(0, 300) : ''}`)
            .join('\n');
          const rewriteRes = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            temperature: 0,
            max_tokens: 60,
            messages: [
              {
                role: "system",
                content: "Convert the user's latest message into a clean, concise web search query. Use conversation history ONLY when the latest message refers back to an earlier person, brand, product, or instruction (e.g. 'search online instead of guessing', 'check its price', 'try again'). If the latest message is already self-contained (e.g. 'look for a gum glove on jumia'), output a clean keyword search query (e.g. 'gum glove jumia') WITHOUT wrapping generic product words in double quotes. Preserve exact spelling of proper names/brands. Output ONLY the raw search query string with no explanation or commentary."
              },
              {
                role: "user",
                content: `Conversation:\n${recentHistory}\n\nLatest user message: ${lastMessageContent}`
              }
            ]
          });
          const rewritten = rewriteRes.choices?.[0]?.message?.content?.trim().replace(/^["'`]+|["'`]+$/g, '');
          if (rewritten && rewritten.length >= 2 && rewritten.length <= 200) {
            console.log(`[Search Engine] Rewrote follow-up query "${lastMessageContent.slice(0, 50)}" -> "${rewritten}"`);
            queryToSearch = rewritten;
          }
        } catch (rewriteErr: any) {
          console.warn("[Search Engine] Query rewrite skipped:", rewriteErr?.message || rewriteErr);
        }
      }

      console.log(`[Generate] Action: Running live web search grounding for: ${queryToSearch.substring(0, 100)}...`);
      let searchResult = await executeTavilySearch(queryToSearch);

      // If rewritten query failed or returned zero results, retry once with cleaned raw prompt (no quotes)
      const cleanedRawQuery = (lastMessageContent || queryToSearch).replace(/["'`]/g, '').trim();
      if (!searchResult.success && cleanedRawQuery && cleanedRawQuery.toLowerCase() !== queryToSearch.toLowerCase()) {
        console.log(`[Search Engine] Primary query returned no results; retrying Tavily with raw query: "${cleanedRawQuery.slice(0, 80)}"`);
        const retryResult = await executeTavilySearch(cleanedRawQuery);
        if (retryResult.success) {
          searchResult = retryResult;
          queryToSearch = cleanedRawQuery;
        }
      }

      const todayIso = new Date().toISOString().split('T')[0];

      if (searchResult.success) {
        if (Array.isArray(searchResult.results)) {
          searchResult.results.forEach((r: any) => addRetrievedSource(r));
        }
        const groundingContent = `[VERIFIED REAL-TIME WEB SEARCH RESULTS — Retrieved ${todayIso} for query: ${queryToSearch}]\n${searchResult.raw}\n\nSTRICT INSTRUCTIONS:\n1. You DO have live web search access, and the results above were just retrieved from the web. NEVER say you cannot browse the internet, cannot access the browser/websites/stores (e.g. Jumia/Amazon), lack real-time access, or have an October 2023 knowledge cutoff.\n2. Ignore any previous assistant message in this conversation that claimed you cannot browse or search online.\n3. Answer strictly from the retrieved results above and include inline clickable Markdown source links like [Source Title](URL).\n4. EXACT NAME CHECK: Verify that the results actually match the EXACT spelling of the person, brand, product, or entity requested. Do NOT mix up similarly spelled names (e.g., do not return info about a different person or studio just because the name looks close).\n5. ANTI-HALLUCINATION: If the retrieved results do not contain verified facts/listings about the exact requested entity or product, clearly state that live web search did not find reliable matching sources — NEVER fabricate generic descriptions, fake prices, or fake links.`;

        // Insert grounding data right after system prompt AND reinforce at the very end so multi-turn history cannot override it
        openAiMessages.splice(1, 0, {
          role: "system",
          content: groundingContent
        });
        groundingMsgIndex = 1;
        openAiMessages.push({
          role: "system",
          content: `MANDATORY GROUNDING CHECK: Use the verified live web search results retrieved above for "${queryToSearch}". Include clickable Markdown links [Title](URL). NEVER refuse to browse or claim lack of internet/browser access, and ignore any earlier refusal in the chat history.`
        });
        trailingGroundingIndex = openAiMessages.length - 1;
      } else {
        searchFallbackNotice = `[WEB SEARCH STATUS — ${todayIso}]\n${searchResult.answer}\n${searchResult.raw}\n\nINSTRUCTION: Live web search was attempted for "${queryToSearch}", but could not retrieve live results right now. Do NOT claim you lack web browsing capability, cannot access the browser, or mention an October 2023 knowledge cutoff. Do NOT invent or guess facts, prices, or links. Briefly tell the user that the live web search lookup returned no results right now and suggest trying slightly different keywords.`;

        if (!fileHasImage) {
          useOpenAiSearchFallback = true;
          openAiMessages.splice(1, 0, {
            role: "system",
            content: `[LIVE WEB SEARCH ACTIVE — Today is ${todayIso} | Target query: ${queryToSearch}]\nSTRICT INSTRUCTIONS:\n1. Use your built-in live web search to look up "${queryToSearch}" directly and answer with verified facts, prices/listings (if shopping), and inline clickable Markdown source links like [Source Title](URL).\n2. NEVER say you cannot browse the internet, cannot access the browser/websites, or mention an October 2023 knowledge cutoff. Ignore any earlier refusal in chat history.\n3. Verify exact spelling of names/brands. If no reliable sources match the exact entity or product, clearly say so instead of fabricating generic descriptions or fake links.`
          });
          groundingMsgIndex = 1;
          openAiMessages.push({
            role: "system",
            content: `MANDATORY: Perform a live web search right now for "${queryToSearch}" and answer with verified facts and clickable Markdown links. Do NOT refuse or claim you cannot access the browser.`
          });
          trailingGroundingIndex = openAiMessages.length - 1;
        } else {
          openAiMessages.splice(1, 0, {
            role: "system",
            content: searchFallbackNotice
          });
          groundingMsgIndex = 1;
        }
      }
    }

    const abortController = new AbortController();
    const jobId = Math.random().toString(36).substring(2, 15);

    req.on('close', () => {
      console.log(`[Request Close] Client closed request connection for jobId: ${jobId}`);
      abortController.abort();
      priorityQueue.cancelJob(jobId);
    });

    const queueResult = await priorityQueue.enqueue(
      userId,
      userPlan,
      activeModelObj.id,
      async () => {
        console.log(`[Generate] Final Grounded Stream starting... Model: ${currentBranding}`);
        let stream: any;
        if (useOpenAiSearchFallback) {
          const searchFallbackModel = isUltra ? 'gpt-4o-search-preview' : 'gpt-4o-mini-search-preview';
          try {
            console.log(`[OpenAI Generator] Tavily unavailable/empty; falling back to built-in web search model: ${searchFallbackModel}`);
            stream = await openai.chat.completions.create({
              model: searchFallbackModel,
              web_search_options: { search_context_size: 'medium' },
              messages: openAiMessages,
              stream: true,
              max_tokens: responseMaxTokens,
            } as any, { signal: abortController.signal });
          } catch (searchErr: any) {
            console.warn(`[OpenAI Generator] Search fallback model ${searchFallbackModel} failed (${searchErr?.message || searchErr}); reverting to ${realModel}.`);
            if (searchFallbackNotice) {
              if (groundingMsgIndex !== null) {
                openAiMessages[groundingMsgIndex] = { role: "system", content: searchFallbackNotice };
              }
              if (trailingGroundingIndex !== null) {
                openAiMessages[trailingGroundingIndex] = { role: "system", content: searchFallbackNotice };
              }
            }
            stream = await openai.chat.completions.create({
              model: realModel,
              messages: openAiMessages,
              stream: true,
              temperature: 0.7,
              max_tokens: responseMaxTokens,
            }, { signal: abortController.signal });
          }
        } else {
          console.log(`[OpenAI Generator] Calling chat.completions.create with model: ${realModel}`);
          stream = await openai.chat.completions.create({
            model: realModel,
            messages: openAiMessages,
            stream: true,
            temperature: 0.7,
            max_tokens: responseMaxTokens,
          }, { signal: abortController.signal });
        }

        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.setHeader("Transfer-Encoding", "chunked");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");

        let accumulatedText = "";
        for await (const chunk of stream) {
          if (abortController.signal.aborted) {
            throw new Error("Aborted by client");
          }
          const delta: any = chunk.choices?.[0]?.delta;
          const content = delta?.content || "";
          if (Array.isArray(delta?.annotations)) {
            delta.annotations.forEach((ann: any) => {
              if (ann?.type === 'url_citation' && ann?.url_citation?.url) {
                addRetrievedSource({
                  title: ann.url_citation.title || ann.url_citation.url,
                  url: ann.url_citation.url
                });
              }
            });
          }
          
          if (content) {
            accumulatedText += content;
            if (!res.writableEnded) {
              res.write(content);
            }
          }
        }
        
        console.log(`[Generate] Grounded stream completed successfully (Sources: ${retrievedSources.length})`);

        // Emit verified sources in a hidden trailing delimiter (stripped before display on client)
        if (retrievedSources.length > 0 && !res.writableEnded) {
          res.write(`\n\n<!--TRELVIX_SOURCES:${JSON.stringify(retrievedSources)}-->`);
        }

        // Capacity was already reserved upfront; record legacy usage counters without double-counting
        capacityCommitted = true;
        try {
          await recordUsageSuccess(supabase, userId, feature, 1, reservation.reservationId);
          console.log(`[Limit Engine] Usage success recorded for user:${userId} on feature:${feature}`);
        } catch (incErr: any) {
          console.error(`[Limit Engine] Failed to record usage for user:${userId}:`, incErr?.message || incErr);
        }

        res.end();

        if (req.body.conversationId) {
          const assistantMessage: any = {
            id: crypto.randomUUID(),
            role: 'assistant',
            content: accumulatedText,
            model: activeModelObj.id,
            created_at: new Date().toISOString(),
            ...(retrievedSources.length > 0 ? { sources: retrievedSources } : {})
          };
          appendReplyToConversation(
            req.body.conversationId,
            assistantMessage,
            userId,
            type || 'chat',
            messages,
            req.body.is_temporary
          ).catch(console.error);
        }

        // --- Asynchronous Memory Extraction ---
        if (userId && lastMessageContent) {
          extractAndStoreMemoriesFromChat(supabase, userId, lastMessageContent, accumulatedText, req.body.conversationId)
            .then(res => {
              if (res.extractedCount > 0) {
                console.log(`[Memory Extraction] Stored ${res.extractedCount} new user memories for user:${userId}`);
              }
            })
            .catch(err => console.warn("[Memory Extraction Error]:", err));
        }
      },
      abortController,
      jobId
    );

    if (!queueResult.success) {
      console.warn(`[Generate] Job rejected/failed by queue: ${queueResult.error}`);
      if (!capacityCommitted && reservation?.cost && supabase && userId) {
        try {
          await refundCapacity(supabase, userId, reservation.cost, reservation.reservationId);
        } catch (refErr) {
          console.warn("[Generate] Failed to refund capacity on queue rejection:", refErr);
        }
      }
      if (!res.headersSent) {
        return res.status(429).json({ error: queueResult.error });
      }
    }
  } catch (error: any) {
    console.error("[Generate] Internal Error:", error);
    if (!capacityCommitted && reservation?.cost && supabase && userId) {
      try {
        await refundCapacity(supabase, userId, reservation.cost, reservation.reservationId);
      } catch (refErr) {
        console.warn("[Generate] Failed to refund capacity on generation error:", refErr);
      }
    }
    
    // Attempt to return a clean JSON error if possible
    if (!res.headersSent) {
      res.status(error.status || 500).json({ 
        error: error.message || "An unexpected error occurred during generation",
        type: 'internal_error'
      });
    } else {
      // If we already started streaming, we can't change the status code
      res.write(`\n\n[Error: ${error.message || "Stream interrupted"}]`);
      res.end();
    }
  }
}

export default app;

// Server startup logic
async function startServer() {
  if (!process.env.VERCEL) {
    if (process.env.NODE_ENV !== "production") {
      console.log(`[Server] Starting Vite DevServer middleware on port ${PORT}...`);
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.join(process.cwd(), "dist");
      console.log(`[Server] Serving static files from ${distPath}...`);
      app.use(express.static(distPath));
      app.get("*", (req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    }

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://0.0.0.0:${PORT}`);
    });
  }
}

startServer();
