package com.semantlink.field;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

@CapacitorPlugin(name = "StrataBond")
public class StrataBondPlugin extends Plugin {
    private ConnectivityManager connectivityManager;
    private volatile Network wifiNetwork = null;
    private volatile Network cellularNetwork = null;
    private ConnectivityManager.NetworkCallback wifiCallback;
    private ConnectivityManager.NetworkCallback cellularCallback;
    private final ExecutorService executor = Executors.newFixedThreadPool(4);

    @Override
    public void load() {
        super.load();
        Context ctx = getContext();
        if (ctx == null) return;
        connectivityManager = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (connectivityManager == null) return;

        registerRadioCallback(NetworkCapabilities.TRANSPORT_WIFI, true);
        registerRadioCallback(NetworkCapabilities.TRANSPORT_CELLULAR, false);
    }

    private void registerRadioCallback(int transport, boolean isWifi) {
        try {
            NetworkRequest req = new NetworkRequest.Builder()
                .addTransportType(transport)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build();

            ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    if (isWifi) {
                        wifiNetwork = network;
                    } else {
                        cellularNetwork = network;
                    }
                    notifyRadioUpdate();
                }

                @Override
                public void onLost(Network network) {
                    if (isWifi && network.equals(wifiNetwork)) {
                        wifiNetwork = null;
                    } else if (!isWifi && network.equals(cellularNetwork)) {
                        cellularNetwork = null;
                    }
                    notifyRadioUpdate();
                }
            };

            if (isWifi) {
                wifiCallback = cb;
            } else {
                cellularCallback = cb;
            }
            connectivityManager.requestNetwork(req, cb);
        } catch (SecurityException | RuntimeException ignored) {
            // Gracefully handle devices without cellular radio or missing permission
        }
    }

    private void notifyRadioUpdate() {
        JSObject status = buildStatusPayload();
        notifyListeners("radioStatusChange", status);
    }

    private JSObject buildStatusPayload() {
        boolean hasWifi = wifiNetwork != null;
        boolean hasCell = cellularNetwork != null;
        JSObject ret = new JSObject();
        ret.put("wifiAvailable", hasWifi);
        ret.put("cellularAvailable", hasCell);
        ret.put("bondedActive", hasWifi && hasCell);
        ret.put("activeRadioCount", (hasWifi ? 1 : 0) + (hasCell ? 1 : 0));
        return ret;
    }

    @PluginMethod
    public void getRadioStatus(PluginCall call) {
        call.resolve(buildStatusPayload());
    }

    @PluginMethod
    public void dualTransmit(PluginCall call) {
        String targetUrl = call.getString("url", "");
        String jsonBody = call.getString("jsonBody", "{}");
        if (targetUrl == null || (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://"))) {
            call.reject("Invalid relay URL for dual-radio transmission.");
            return;
        }

        Network wifi = wifiNetwork;
        Network cell = cellularNetwork;

        // If both Wi-Fi and Cellular are up, fire MIRROR_DUP simultaneously over both OS interfaces
        if (wifi != null && cell != null) {
            AtomicBoolean resolved = new AtomicBoolean(false);
            AtomicInteger failedCount = new AtomicInteger(0);

            Runnable wifiTask = () -> dispatchSingleRadio(wifi, "wifi", targetUrl, jsonBody, true, resolved, failedCount, 2, call);
            Runnable cellTask = () -> dispatchSingleRadio(cell, "cellular", targetUrl, jsonBody, true, resolved, failedCount, 2, call);

            executor.submit(wifiTask);
            executor.submit(cellTask);
            return;
        }

        // Single active radio fallback (explicit bound network or OS default)
        Network singleNet = wifi != null ? wifi : cell;
        String label = wifi != null ? "wifi" : (cell != null ? "cellular" : "default");
        AtomicBoolean resolved = new AtomicBoolean(false);
        AtomicInteger failedCount = new AtomicInteger(0);
        executor.submit(() -> dispatchSingleRadio(singleNet, label, targetUrl, jsonBody, false, resolved, failedCount, 1, call));
    }

    private void dispatchSingleRadio(
        Network network,
        String radioLabel,
        String targetUrl,
        String jsonBody,
        boolean dualDispatched,
        AtomicBoolean resolved,
        AtomicInteger failedCount,
        int totalAttempts,
        PluginCall call
    ) {
        long t0 = System.currentTimeMillis();
        HttpURLConnection conn = null;
        try {
            URL url = new URL(targetUrl);
            conn = network != null
                ? (HttpURLConnection) network.openConnection(url)
                : (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(4500);
            conn.setReadTimeout(5500);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("X-Strata-Radio", radioLabel);

            byte[] outBytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(outBytes);
                os.flush();
            }

            int statusCode = conn.getResponseCode();
            InputStream is = statusCode >= 200 && statusCode < 400 ? conn.getInputStream() : conn.getErrorStream();
            StringBuilder sb = new StringBuilder();
            if (is != null) {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) {
                        sb.append(line);
                    }
                }
            }

            long elapsed = Math.max(1L, System.currentTimeMillis() - t0);
            if (statusCode >= 200 && statusCode < 300) {
                if (resolved.compareAndSet(false, true)) {
                    JSObject res = new JSObject();
                    res.put("ok", true);
                    res.put("winner", radioLabel);
                    res.put("dualDispatched", dualDispatched);
                    res.put("statusCode", statusCode);
                    res.put("latencyMs", elapsed);
                    res.put("responseBody", sb.toString());
                    call.resolve(res);
                }
            } else {
                if (failedCount.incrementAndGet() >= totalAttempts && resolved.compareAndSet(false, true)) {
                    JSObject res = new JSObject();
                    res.put("ok", false);
                    res.put("winner", radioLabel);
                    res.put("dualDispatched", dualDispatched);
                    res.put("statusCode", statusCode);
                    res.put("latencyMs", elapsed);
                    res.put("responseBody", sb.toString());
                    call.resolve(res);
                }
            }
        } catch (Exception err) {
            if (failedCount.incrementAndGet() >= totalAttempts && resolved.compareAndSet(false, true)) {
                call.reject("Dual-radio transmit failed: " + err.getMessage());
            }
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        if (connectivityManager != null) {
            try {
                if (wifiCallback != null) connectivityManager.unregisterNetworkCallback(wifiCallback);
            } catch (Exception ignored) {}
            try {
                if (cellularCallback != null) connectivityManager.unregisterNetworkCallback(cellularCallback);
            } catch (Exception ignored) {}
        }
        executor.shutdownNow();
    }
}
