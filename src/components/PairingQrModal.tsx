import React, { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, Lock, QrCode, Radio, X } from 'lucide-react';

interface PairingQrModalProps {
  open: boolean;
  onClose: () => void;
  cid: string;
  relayBaseUrl?: string;
  activePathCount: number;
  connectedReceivers: number;
  encryptionEnabled: boolean;
  onOpenLocalReceiver?: () => void;
}

export function buildReceiverPairingUrl(cid: string, relayBaseUrl?: string): string {
  const rawBase = (relayBaseUrl || '').trim() || (typeof window !== 'undefined' ? window.location.origin : '');
  const normalizedBase = /^https?:\/\//i.test(rawBase) ? rawBase : `https://${rawBase}`;
  let url: URL;
  try {
    url = new URL(normalizedBase);
  } catch {
    url = new URL(typeof window !== 'undefined' ? window.location.origin : 'https://localhost:3000');
  }
  url.searchParams.set('view', 'receiver');
  if (cid.trim()) {
    url.searchParams.set('cid', cid.trim());
  }
  if (relayBaseUrl && relayBaseUrl.trim()) {
    url.searchParams.set('relay', relayBaseUrl.trim());
  }
  return url.toString();
}

export function PairingQrModal({
  open,
  onClose,
  cid,
  relayBaseUrl,
  activePathCount,
  connectedReceivers,
  encryptionEnabled,
  onOpenLocalReceiver,
}: PairingQrModalProps) {
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copied, setCopied] = useState<boolean>(false);

  const pairingUrl = useMemo(
    () => buildReceiverPairingUrl(cid, relayBaseUrl),
    [cid, relayBaseUrl]
  );

  useEffect(() => {
    if (!open || !pairingUrl) return;
    let active = true;
    QRCode.toDataURL(pairingUrl, {
      width: 240,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#0f172a',
        light: '#ffffff',
      },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [open, pairingUrl]);

  if (!open) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(pairingUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in restricted iframe
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Pair second device with QR code"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white border border-slate-200 rounded-md w-full max-w-md overflow-hidden shadow-lg">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200 bg-slate-50/70">
          <div className="flex items-center gap-2">
            <QrCode className="w-4 h-4 text-sky-700" />
            <h3 className="text-sm font-semibold text-slate-900">
              Scan to Watch &amp; Listen Live
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close pairing dialog"
            className="text-slate-500 hover:text-slate-900"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <p className="text-xs text-slate-600 leading-relaxed">
            Point a second phone or tablet camera at this code. It automatically opens{' '}
            <strong className="text-slate-900">Live Receiver</strong>, binds to your active Strata
            session, and auto-reconnects if signal drops.
          </p>

          <div className="flex flex-col items-center justify-center p-4 bg-slate-50 border border-slate-200 rounded-md">
            {qrDataUrl ? (
              <img
                src={qrDataUrl}
                alt="QR code for Live Receiver pairing"
                width={220}
                height={220}
                className="w-[220px] h-[220px] rounded bg-white p-1.5 border border-slate-200"
              />
            ) : (
              <div className="w-[220px] h-[220px] flex items-center justify-center text-xs font-mono text-slate-400">
                Generating QR...
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[11px] font-mono text-slate-600">
              <span>
                CID <strong className="text-slate-900">{cid || 'AUTO'}</strong>
              </span>
              <span>·</span>
              <span>{activePathCount}/3 paths</span>
              <span>·</span>
              <span className="text-teal-700 font-semibold">
                {connectedReceivers} live rx
              </span>
            </div>
          </div>

          {encryptionEnabled && (
            <div className="flex items-start gap-2 px-3 py-2 bg-teal-50/70 border border-teal-200 rounded text-[11px] text-teal-900">
              <Lock className="w-3.5 h-3.5 shrink-0 mt-0.5 text-teal-700" />
              <span>
                AES-256-GCM encryption is active. Custom passphrases are never placed inside QR
                links—enter your shared passphrase on Device 2 if you set a custom key.
              </span>
            </div>
          )}

          <div className="p-2.5 bg-slate-50 border border-slate-200 rounded text-[11px] font-mono text-slate-600 break-all select-all">
            {pairingUrl}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {onOpenLocalReceiver && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenLocalReceiver();
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-sky-800 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded transition-colors"
              >
                <Radio className="w-3.5 h-3.5" />
                Open Receiver Here
              </button>
            )}
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-sky-700 hover:bg-sky-800 rounded transition-colors"
            >
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Link Copied' : 'Copy Pairing Link'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
