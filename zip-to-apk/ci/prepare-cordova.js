'use strict';
// Dipanggil oleh GitHub Actions:
//   node ci/prepare-cordova.js <dir-proyek-cordova>
// Env wajib: APP_NAME, PACKAGE_NAME, VERSION_NAME, VERSION_CODE
// Menulis ulang config.xml dengan nilai dari user (dengan escape XML, aman dari injeksi).

const fs = require('fs');
const path = require('path');

const projectDir = process.argv[2];
const env = process.env;

if (!projectDir) {
  console.error('Pemakaian: node prepare-cordova.js <dir-proyek>');
  process.exit(1);
}
for (const key of ['APP_NAME', 'PACKAGE_NAME', 'VERSION_NAME', 'VERSION_CODE']) {
  if (!env[key]) {
    console.error(`Variabel ${key} kosong`);
    process.exit(1);
  }
}
if (!fs.existsSync(path.join(projectDir, 'www', 'index.html'))) {
  console.error('www/index.html tidak ditemukan');
  process.exit(1);
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

const config = `<?xml version="1.0" encoding="UTF-8"?>
<widget id="${esc(env.PACKAGE_NAME)}"
        version="${esc(env.VERSION_NAME)}"
        android-versionCode="${esc(env.VERSION_CODE)}"
        xmlns="http://www.w3.org/ns/widgets"
        xmlns:cdv="http://cordova.apache.org/ns/1.0">
    <name>${esc(env.APP_NAME)}</name>
    <description>Dibuat dengan Online ZIP-to-APK Compiler</description>
    <author email="noreply@example.com" href="https://example.com">ZIP-to-APK</author>
    <content src="index.html" />
    <access origin="*" />
    <allow-intent href="http://*/*" />
    <allow-intent href="https://*/*" />
    <allow-intent href="tel:*" />
    <allow-intent href="sms:*" />
    <allow-intent href="mailto:*" />
    <allow-intent href="geo:*" />
    <preference name="orientation" value="default" />
    <preference name="DisallowOverscroll" value="true" />
    <preference name="AndroidLaunchMode" value="singleTop" />
    <preference name="android-minSdkVersion" value="24" />
    <preference name="android-targetSdkVersion" value="34" />
</widget>
`;

fs.writeFileSync(path.join(projectDir, 'config.xml'), config, 'utf8');
console.log(`config.xml ditulis: ${env.PACKAGE_NAME} v${env.VERSION_NAME} (versionCode ${env.VERSION_CODE})`);
