import { Capacitor } from '@capacitor/core';

const RELAY_URL_STORAGE_KEY = 'semantlink_relay_url_v1';

export function isNativeAppRuntime(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function normalizeRelayUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function getDefaultRelayUrl(): string {
  try {
    const envVal = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_DEFAULT_RELAY_URL;
    return envVal ? normalizeRelayUrl(envVal) : '';
  } catch {
    return '';
  }
}

export function getSavedRelayUrl(): string {
  const defaultUrl = getDefaultRelayUrl();
  if (typeof window === 'undefined') return defaultUrl;
  try {
    const saved = window.localStorage.getItem(RELAY_URL_STORAGE_KEY) || '';
    return normalizeRelayUrl(saved) || defaultUrl;
  } catch {
    return defaultUrl;
  }
}

export function saveRelayUrl(raw: string): string {
  const normalized = normalizeRelayUrl(raw);
  if (typeof window !== 'undefined') {
    try {
      if (normalized) {
        window.localStorage.setItem(RELAY_URL_STORAGE_KEY, normalized);
      } else {
        window.localStorage.removeItem(RELAY_URL_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota errors
    }
  }
  return normalized || getDefaultRelayUrl();
}

export function hasReachableRelayApi(): boolean {
  if (!isNativeAppRuntime()) return true;
  return Boolean(getSavedRelayUrl());
}

export function apiUrl(path: string, explicitRelayBase?: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const base =
    explicitRelayBase !== undefined
      ? normalizeRelayUrl(explicitRelayBase)
      : getSavedRelayUrl();
  if (base) {
    return `${base}${cleanPath}`;
  }
  return cleanPath;
}
