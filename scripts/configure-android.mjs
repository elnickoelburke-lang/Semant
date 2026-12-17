import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const manifestPath = path.join(rootDir, 'android/app/src/main/AndroidManifest.xml');
const stringsPath = path.join(rootDir, 'android/app/src/main/res/values/strings.xml');
const javaPkgDir = path.join(rootDir, 'android/app/src/main/java/com/semantlink/field');
const mainActivityPath = path.join(javaPkgDir, 'MainActivity.java');
const pluginSrcPath = path.join(rootDir, 'android-native/StrataBondPlugin.java');
const pluginDestPath = path.join(javaPkgDir, 'StrataBondPlugin.java');

if (!fs.existsSync(manifestPath)) {
  console.error('AndroidManifest.xml not found. Run `npx cap add android` first.');
  process.exit(1);
}

let manifest = fs.readFileSync(manifestPath, 'utf8');

const requiredEntries = [
  '<uses-permission android:name="android.permission.INTERNET" />',
  '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />',
  '<uses-permission android:name="android.permission.CHANGE_NETWORK_STATE" />',
  '<uses-permission android:name="android.permission.CAMERA" />',
  '<uses-permission android:name="android.permission.RECORD_AUDIO" />',
  '<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />',
  '<uses-feature android:name="android.hardware.camera" android:required="false" />',
  '<uses-feature android:name="android.hardware.microphone" android:required="false" />',
];

const missingEntries = requiredEntries.filter((entry) => !manifest.includes(entry));
if (missingEntries.length > 0) {
  manifest = manifest.replace(
    '</manifest>',
    `    ${missingEntries.join('\n    ')}\n</manifest>`
  );
}

if (!manifest.includes('android:usesCleartextTraffic')) {
  manifest = manifest.replace(
    '<application',
    '<application\n        android:usesCleartextTraffic="true"'
  );
}

fs.writeFileSync(manifestPath, manifest, 'utf8');

if (fs.existsSync(stringsPath)) {
  let stringsXml = fs.readFileSync(stringsPath, 'utf8');
  stringsXml = stringsXml
    .replace(/<string name="app_name">.*?<\/string>/, '<string name="app_name">SemantLink</string>')
    .replace(
      /<string name="title_activity_main">.*?<\/string>/,
      '<string name="title_activity_main">SemantLink</string>'
    );
  fs.writeFileSync(stringsPath, stringsXml, 'utf8');
}

// Install native Wi-Fi + Cellular dual-radio bonding plugin & register it in MainActivity.java
if (fs.existsSync(pluginSrcPath) && fs.existsSync(javaPkgDir)) {
  fs.copyFileSync(pluginSrcPath, pluginDestPath);
  const mainActivitySource = `package com.semantlink.field;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(StrataBondPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
`;
  fs.writeFileSync(mainActivityPath, mainActivitySource, 'utf8');
  console.log('Installed StrataBondPlugin.java (native Wi-Fi + Cellular bonding) and updated MainActivity.java.');
}

console.log('Configured AndroidManifest.xml (camera, mic, CHANGE_NETWORK_STATE, cleartext relay) and strings.xml.');
