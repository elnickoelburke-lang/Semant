import { Capacitor, registerPlugin } from '@capacitor/core';

export interface NativeRadioBondStatus {
  available: boolean;
  wifiAvailable: boolean;
  cellularAvailable: boolean;
  bondedActive: boolean;
  activeRadioCount: number;
  lastWinner?: 'wifi' | 'cellular' | 'default' | null;
  lastDualDispatched?: boolean;
  lastLatencyMs?: number | null;
}

export interface DualTransmitResponse {
  ok: boolean;
  winner: 'wifi' | 'cellular' | 'default';
  dualDispatched: boolean;
  statusCode: number;
  latencyMs: number;
  responseBody: string;
}

interface StrataBondPluginInterface {
  getRadioStatus(): Promise<{
    wifiAvailable: boolean;
    cellularAvailable: boolean;
    bondedActive: boolean;
    activeRadioCount: number;
  }>;
  dualTransmit(options: { url: string; jsonBody: string }): Promise<DualTransmitResponse>;
}

let cachedStrataBondPlugin: StrataBondPluginInterface | null = null;

function getStrataBondPlugin(): StrataBondPluginInterface | null {
  if (!isNativeBondPluginAvailable()) return null;
  if (!cachedStrataBondPlugin) {
    cachedStrataBondPlugin = registerPlugin<StrataBondPluginInterface>('StrataBond');
  }
  return cachedStrataBondPlugin;
}

export function isNativeBondPluginAvailable(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('StrataBond');
  } catch {
    return false;
  }
}

export async function getNativeRadioBondStatus(): Promise<NativeRadioBondStatus> {
  const plugin = getStrataBondPlugin();
  if (!plugin) {
    return {
      available: false,
      wifiAvailable: false,
      cellularAvailable: false,
      bondedActive: false,
      activeRadioCount: 0,
    };
  }
  try {
    const res = await plugin.getRadioStatus();
    return {
      available: true,
      wifiAvailable: Boolean(res.wifiAvailable),
      cellularAvailable: Boolean(res.cellularAvailable),
      bondedActive: Boolean(res.bondedActive),
      activeRadioCount: Number(res.activeRadioCount || 0),
    };
  } catch {
    return {
      available: false,
      wifiAvailable: false,
      cellularAvailable: false,
      bondedActive: false,
      activeRadioCount: 0,
    };
  }
}

export async function nativeDualRadioPost(
  url: string,
  payloadObject: Record<string, unknown>
): Promise<DualTransmitResponse | null> {
  const plugin = getStrataBondPlugin();
  if (!plugin) return null;
  return plugin.dualTransmit({
    url,
    jsonBody: JSON.stringify(payloadObject),
  });
}
