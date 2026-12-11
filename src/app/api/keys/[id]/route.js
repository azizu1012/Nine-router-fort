import { NextResponse } from "next/server";
import { deleteApiKey, getApiKeyById, updateApiKey } from "@/lib/localDb";
import { validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { validateKeyLimitInput } from "@/shared/utils/keyLimits.js";
import { API_KEY_NAME_MAX_LENGTH, API_KEY_NOTE_MAX_LENGTH } from "@/shared/constants/apiKeys.js";

// GET /api/keys/[id] - Get single key
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const key = await getApiKeyById(id);
    if (!key) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }
    return NextResponse.json({ key });
  } catch (error) {
    console.log("Error fetching key:", error);
    return NextResponse.json({ error: "Failed to fetch key" }, { status: 500 });
  }
}

// PUT /api/keys/[id] - Update key
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { isActive, access, name, note, allowedProviders, limitTpm, limitRpd, limitConcurrency } = body;

    const existing = await getApiKeyById(id);
    if (!existing) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    const updateData = {};
    if (isActive !== undefined) updateData.isActive = isActive;
    if (name !== undefined) {
      if (typeof name !== "string" || !name.trim()) {
        return NextResponse.json({ error: "Name is required" }, { status: 400 });
      }
      const trimmed = name.trim();
      if (trimmed.length > API_KEY_NAME_MAX_LENGTH) {
        return NextResponse.json({ error: `Name must be ${API_KEY_NAME_MAX_LENGTH} characters or fewer` }, { status: 400 });
      }
      updateData.name = trimmed;
    }
    if (note !== undefined) {
      if (note !== null && typeof note !== "string") {
        return NextResponse.json({ error: "Note must be a string" }, { status: 400 });
      }
      const trimmed = (note || "").trim();
      if (trimmed.length > API_KEY_NOTE_MAX_LENGTH) {
        return NextResponse.json({ error: `Note must be ${API_KEY_NOTE_MAX_LENGTH} characters or fewer` }, { status: 400 });
      }
      updateData.note = trimmed || null;
    }
    if (access !== undefined) {
      const checked = validateKeyAccessInput(access);
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
      updateData.access = checked.value;
    }
    const limits = validateKeyLimitInput(body);
    if (!limits.ok) return NextResponse.json({ error: limits.error }, { status: 400 });
    Object.assign(updateData, limits.value);
    if (allowedProviders !== undefined) {
      updateData.allowedProviders = Array.isArray(allowedProviders) ? allowedProviders : null;
    }
    for (const [field, value] of [["limitTpm", limitTpm], ["limitRpd", limitRpd], ["limitConcurrency", limitConcurrency]]) {
      if (value !== undefined) updateData[field] = value;
    }

    const updated = await updateApiKey(id, updateData);
    // A changed pause/allow-list/limit must take effect on the next request.
    const { invalidateApiKeyCache } = await import("@/sse/services/auth.js");
    const { getApiKeyById } = await import("@/lib/localDb");
    invalidateApiKeyCache((await getApiKeyById(id))?.key || null);
    invalidateApiKeyCache();

    return NextResponse.json({ key: updated });
  } catch (error) {
    console.log("Error updating key:", error);
    return NextResponse.json({ error: "Failed to update key" }, { status: 500 });
  }
}

// DELETE /api/keys/[id] - Delete API key
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const existing = await getApiKeyById(id);
    if (!existing) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    const deleted = await deleteApiKey(id);
    if (!deleted) {
      return NextResponse.json({ error: "Failed to delete key" }, { status: 500 });
    }

    // Drop the deleted key's counters so its concurrency slot is freed at once.
    const { invalidateApiKeyCache } = await import("@/sse/services/auth.js");
    if (existing.key) invalidateApiKeyCache(existing.key);
    invalidateApiKeyCache();

    return NextResponse.json({ message: "Key deleted successfully" });
  } catch (error) {
    console.log("Error deleting key:", error);
    return NextResponse.json({ error: "Failed to delete key" }, { status: 500 });
  }
}
