import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.emalyaditha.embudget',
  appName: 'EM Budget',
  webDir: 'build/ios-web',
  ios: {
    contentInset: 'never',
    backgroundColor: '#faf9f5',
  },
  plugins: {
    CapacitorHttp: { enabled: true },
  },
};

export default config;
