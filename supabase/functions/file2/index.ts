import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const respond = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });

const url = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

const db = createClient(url, serviceKey);

async function verifyAdmin(req: Request) {
  const token = req.headers
    .get("Authorization")
    ?.replace(/^Bearer\s+/i, "");

  if (!token) return null;

  const auth = createClient(url, anonKey);

  const { data, error } = await auth.auth.getUser(token);

  if (error || !data.user) return null;

  const { data: admin } = await db
    .from("admin_users")
    .select("user_id, role")
    .eq("user_id", data.user.id)
    .maybeSingle();

  if (
    !admin ||
    !["admin", "super_admin"].includes(admin.role)
  ) {
    return null;
  }

  return data.user;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return respond({
      success: false,
      message: "درخواست نامعتبر است.",
    }, 405);
  }

  try {
    const admin = await verifyAdmin(req);

    if (!admin) {
      return respond({
        success: false,
        message: "فقط مدیر مجاز به مشاهده درخواست‌ها است.",
      }, 403);
    }

    const body = await req.json();
    const status = body.status || "pending";

    const allowedStatuses = [
      "pending",
      "approved",
      "rejected",
    ];

    if (!allowedStatuses.includes(status)) {
      return respond({
        success: false,
        message: "وضعیت درخواست معتبر نیست.",
      }, 400);
    }

    const { data: requests, error } = await db
      .from("customer_verification_requests")
      .select(`
        id,
        first_name,
        last_name,
        phone,
        current_address,
        account_type,
        document_path,
        face_path,
        status,
        customer_code,
        created_at,
        reviewed_at
      `)
      .eq("status", status)
      .order("created_at", { ascending: false });

    if (error) {
      console.error("Request list error:", error);

      return respond({
        success: false,
        message: "دریافت درخواست‌ها ناموفق بود.",
      }, 500);
    }

    const results = [];

    for (const item of requests || []) {
      const { data: document } = await db.storage
        .from("customer-verification")
        .createSignedUrl(item.document_path, 300);

      const { data: face } = await db.storage
        .from("customer-verification")
        .createSignedUrl(item.face_path, 300);

      results.push({
        id: item.id,
        first_name: item.first_name,
        last_name: item.last_name,
        full_name: `${item.first_name} ${item.last_name}`,
        phone: item.phone,
        current_address: item.current_address,
        account_type: item.account_type,
        status: item.status,
        customer_code: item.customer_code,
        created_at: item.created_at,
        reviewed_at: item.reviewed_at,
        document_url: document?.signedUrl || null,
        face_url: face?.signedUrl || null,
      });
    }

    return respond({
      success: true,
      count: results.length,
      requests: results,
    });

  } catch (error) {
    console.error("file2 error:", error);

    return respond({
      success: false,
      message: "خطای داخلی سرور رخ داد.",
    }, 500);
  }
});
