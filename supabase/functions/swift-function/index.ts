import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const supabase = createClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false },
});

function makeCustomerCode() {
  return "KB" + Date.now().toString().slice(-8);
}

async function checkAdmin(req: Request) {
  const token = req.headers.get("Authorization")?.replace("Bearer ", "");

  if (!token) return null;

  const authClient = createClient(
    supabaseUrl,
    Deno.env.get("SUPABASE_ANON_KEY")!,
  );

  const { data: userData, error: userError } =
    await authClient.auth.getUser(token);

  if (userError || !userData.user) return null;

  const { data: admin } = await supabase
    .from("admin_users")
    .select("user_id, role")
    .eq("user_id", userData.user.id)
    .maybeSingle();

  if (!admin || !["admin", "super_admin"].includes(admin.role)) {
    return null;
  }

  return userData.user;
}

async function submitVerification(body: any) {
  const {
    first_name,
    last_name,
    phone,
    current_address,
    account_type,
    document_base64,
    face_base64,
  } = body;

  if (
    !first_name || !last_name || !phone ||
    !current_address || !account_type ||
    !document_base64 || !face_base64
  ) {
    return jsonResponse({
      success: false,
      message: "تمام اطلاعات و مدارک الزامی است.",
    }, 400);
  }

  if (
    document_base64.length > 8_000_000 ||
    face_base64.length > 8_000_000
  ) {
    return jsonResponse({
      success: false,
      message: "حجم تصاویر بیش از حد مجاز است.",
    }, 400);
  }

  const requestId = crypto.randomUUID();
  const bucket = "customer-verification";

  const decodeImage = (value: string) => {
    const clean = value.includes(",") ? value.split(",").pop()! : value;
    return Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
  };

  const documentPath = `${requestId}/document.jpg`;
  const facePath = `${requestId}/face.jpg`;

  const documentBytes = decodeImage(document_base64);
  const faceBytes = decodeImage(face_base64);

  const { error: documentError } = await supabase.storage
    .from(bucket)
    .upload(documentPath, documentBytes, {
      contentType: "image/jpeg",
      upsert: false,
    });

  if (documentError) {
    return jsonResponse({
      success: false,
      message: "بارگذاری تصویر مدرک ناموفق بود: " + documentError.message,
    }, 500);
  }  const { error: faceError } = await supabase.storage
    .from(bucket)
    .upload(facePath, faceBytes, {
      contentType: "image/jpeg",
      upsert: false,
    });

  if (faceError) {
    await supabase.storage.from(bucket).remove([documentPath]);

    return jsonResponse({
      success: false,
      message: "بارگذاری عکس چهره ناموفق بود: " + faceError.message,
    }, 500);
  }

  const { data, error } = await supabase
    .from("customer_verification_requests")
    .insert({
      first_name,
      last_name,
      phone,
      current_address,
      account_type,
      document_path: documentPath,
      face_path: facePath,
      status: "pending",
    })
    .select("id")
    .single();

  if (error) {
    await supabase.storage.from(bucket).remove([
      documentPath,
      facePath,
    ]);

    return jsonResponse({
      success: false,
      message: "ثبت درخواست ناموفق بود: " + error.message,
    }, 500);
  }

  return jsonResponse({
    success: true,
    message: "درخواست احراز هویت با موفقیت ارسال شد.",
    request_id: data.id,
  });
}

async function approveVerification(body: any, req: Request) {
  const admin = await checkAdmin(req);

  if (!admin) {
    return jsonResponse({
      success: false,
      message: "دسترسی مدیر تأیید نشد.",
    }, 403);
  }

  const { request_id } = body;

  if (!request_id) {
    return jsonResponse({
      success: false,
      message: "شناسه درخواست الزامی است.",
    }, 400);
  }

  const { data: request, error: requestError } = await supabase
    .from("customer_verification_requests")
    .select("*")
    .eq("id", request_id)
    .eq("status", "pending")
    .single();

  if (requestError || !request) {
    return jsonResponse({
      success: false,
      message: "درخواست پیدا نشد یا قبلاً بررسی شده است.",
    }, 404);
  }

  const customerCode = makeCustomerCode();

  const { error: profileError } = await supabase
    .from("customer_profiles")
    .insert({
      customer_code: customerCode,
      full_name: `${request.first_name} ${request.last_name}`,
      phone: request.phone,
      registration_status: "approved",
    });

  if (profileError) {
    return jsonResponse({
      success: false,
      message: "ساخت حساب مشتری ناموفق بود: " + profileError.message,
    }, 500);
  }

  const { error: updateError } = await supabase
    .from("customer_verification_requests")
    .update({
      status: "approved",
      customer_code: customerCode,
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", request_id)
    .eq("status", "pending");

  if (updateError) {
    return jsonResponse({
      success: false,
      message: "به‌روزرسانی درخواست ناموفق بود: " + updateError.message,
    }, 500);
  }

  return jsonResponse({
    success: true,
    message: "مشتری تأیید شد.",
    customer_code: customerCode,
  });
}

async function rejectVerification(body: any, req: Request) {
  const admin = await checkAdmin(req);

  if (!admin) {
    return jsonResponse({
      success: false,
      message: "دسترسی مدیر تأیید نشد.",
    }, 403);
  }

  if (!body.request_id) {
    return jsonResponse({
      success: false,
      message: "شناسه درخواست الزامی است.",
    }, 400);
  }

  const { error } = await supabase
    .from("customer_verification_requests")
    .update({
      status: "rejected",
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", body.request_id)
    .eq("status", "pending");

  if (error) {
    return jsonResponse({
      success: false,
      message: "رد درخواست ناموفق بود: " + error.message,
    }, 500);
  }

  return jsonResponse({
    success: true,
    message: "درخواست رد شد.",
  });
}

async function verifyCustomerCode(body: any) {
  const customerCode = String(body.customer_code || "").trim();

  if (!customerCode) {
    return jsonResponse({
      success: false,
      message: "کد مشتری را وارد کنید.",
    }, 400);
  }

  const { data: customer, error } = await supabase
    .from("customer_profiles")
    .select("customer_code, full_name, phone")
    .eq("customer_code", customerCode)
    .eq("registration_status", "approved")
    .maybeSingle();

  if (error || !customer) {
    return jsonResponse({
      success: false,
      message: "کد مشتری معتبر نیست یا حساب تأیید نشده است.",
    }, 404);
  }

  return jsonResponse({
    success: true,
    message: "ورود مشتری موفق بود.",
    customer,
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({
      success: false,
      message: "فقط درخواست POST مجاز است.",
    }, 405);
  }

  try {
    const body = await req.json();

    switch (body.action) {
      case "submit_verification":
        return await submitVerification(body);

      case "approve_verification":
        return await approveVerification(body, req);

      case "reject_verification":
        return await rejectVerification(body, req);

      case "verify_customer_code":
        return await verifyCustomerCode(body);

      default:
        return jsonResponse({
          success: false,
          message: "نوع درخواست نامعتبر است.",
        }, 400);
    }
  } catch (error) {
    console.error("swift-function error:", error);

    return jsonResponse({
      success: false,
      message: "خطای داخلی سرور رخ داد.",
    }, 500);
  }
});
