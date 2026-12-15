import type { VoiceProfile } from '../types/codec';

export interface ScenePreset {
  id: string;
  name: string;
  category: string;
  imageUrl: string;
  deltaPairUrl?: string;
  deltaPairName?: string;
  resolutionLabel: string;
  description: string;
}

export const SCENE_PRESETS: ScenePreset[] = [
  {
    id: 'highway-t0',
    name: 'Coastal Highway T0',
    category: 'Aerial Mobility',
    imageUrl: '/src/assets/images/drone_highway_t0_1797110399317.jpg',
    deltaPairUrl: '/src/assets/images/drone_highway_t1_1797110399164.jpg',
    deltaPairName: 'Coastal Highway T1 (+5s)',
    resolutionLabel: '1280 × 720',
    description: 'Elevated coastal drone optical feed tracking multi-lane vehicle flow.',
  },
  {
    id: 'highway-t1',
    name: 'Coastal Highway T1',
    category: 'Aerial Mobility',
    imageUrl: '/src/assets/images/drone_highway_t1_1797110399164.jpg',
    resolutionLabel: '1280 × 720',
    description: 'Subsequent frame (+5 s) with lane overtake and emergency unit entry.',
  },
  {
    id: 'urban-rescue',
    name: 'Urban Emergency Grid',
    category: 'Public Safety',
    imageUrl: '/src/assets/images/urban_rescue_scene_1797110400624.jpg',
    resolutionLabel: '1280 × 720',
    description: 'Intersection response feed with apparatus, responders, and road hazard.',
  },
  {
    id: 'robotics-cell',
    name: 'Robotics Assembly Cell',
    category: 'Industrial Edge',
    imageUrl: '/src/assets/images/robotics_lab_bench_1797110400241.jpg',
    resolutionLabel: '1280 × 720',
    description: 'Overhead teleoperation feed with 6-axis arm, PCB payload, and fiducials.',
  },
];

export interface AudioPreset {
  id: string;
  name: string;
  domain: string;
  voiceName: VoiceProfile;
  style: string;
  scriptText: string;
}

export const AUDIO_PRESETS: AudioPreset[] = [
  {
    id: 'flight-corridor',
    name: 'Autonomous Corridor Dispatch',
    domain: 'Aviation Link',
    voiceName: 'Kore',
    style: 'Calm, crisp air-traffic corridor controller with clear articulation',
    scriptText:
      'Drone unit four-alpha, hold altitude at one hundred twenty meters. Emergency response vehicle entering southbound lane two on coastal sector seven. Reroute optical relay to sector north.',
  },
  {
    id: 'maritime-relay',
    name: 'Offshore Maritime Weather Relay',
    domain: 'Maritime HF/VHF',
    voiceName: 'Charon',
    style: 'Steady, authoritative maritime coast guard radio announcer',
    scriptText:
      'Coast station delta reporting wind shift to northwest twenty-eight knots, wave height three point four meters. All autonomous surface vessels maintain twelve-degree starboard offset from buoy nine.',
  },
  {
    id: 'medical-triage',
    name: 'Remote Field Triage Telemetry',
    domain: 'Telemedicine Edge',
    voiceName: 'Zephyr',
    style: 'Focused, reassuring emergency field paramedic reporting clearly',
    scriptText:
      'Mobile unit six to central trauma desk. Patient stable, blood oxygen ninety-seven percent, heart rate eighty-four. Requesting surgical telemetry link readiness at landing pad two in four minutes.',
  },
];

export async function imageUrlToBase64(url: string): Promise<{
  base64: string;
  mimeType: string;
  width: number;
  height: number;
}> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.crossOrigin = 'anonymous';
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(`Unable to load image asset: ${url}`));
    el.src = url;
  });

  // Cap payload dimension sent to encoder to 1024px wide while preserving original resolution metrics
  const maxW = 1024;
  const scale = img.naturalWidth > maxW ? maxW / img.naturalWidth : 1;
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0, w, h);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.88);

  return {
    base64: dataUrl.split(',')[1],
    mimeType: 'image/jpeg',
    width: img.naturalWidth || 1280,
    height: img.naturalHeight || 720,
  };
}
