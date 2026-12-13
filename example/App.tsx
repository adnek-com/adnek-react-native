import { Adnek, AdnekErrorBoundary } from '@adnek/react-native';
import { useEffect, useState } from 'react';
import { Button, Linking, ScrollView, StyleSheet, Text } from 'react-native';

// Point this at your adnek instance and app, then set dryRun to false. In development, http:// works for localhost,
// 10.0.2.2 (Android emulator) and LAN addresses.
Adnek.init({
  endpoint: 'https://analytics.example.com',
  siteId: 1,
  appId: 'com.example.adnekdemo', // needed in Expo Go, whose own app id is host.exp.Exponent
  appVersion: '1.0.0',
  debug: true,
  dryRun: true,
});
Adnek.captureErrors();
// The link that launched the app: screens tracked meanwhile wait for it (at most 2 s) and carry its campaign.
Adnek.trackDeepLink(Linking.getInitialURL());
Linking.addEventListener('url', ({ url }) => Adnek.trackDeepLink(url));

const screens = ['Home', 'Products', 'Settings'] as const;
type Screen = (typeof screens)[number];

function Crash(): never {
  throw new Error('Render error from the demo');
}

export default function App() {
  const [screen, setScreen] = useState<Screen>('Home');
  const [crash, setCrash] = useState(false);
  const [consent, setConsent] = useState(false);

  useEffect(() => {
    Adnek.trackScreen(screen);
  }, [screen]);

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text style={styles.title}>adnek demo: {screen}</Text>
      {screens.map((s) => (
        <Button key={s} title={`Go to ${s}`} onPress={() => setScreen(s)} />
      ))}
      <Button title="Event" onPress={() => Adnek.trackEvent('demo_tap', { props: { plan: 'pro' } })} />
      <Button
        title="Order"
        onPress={() =>
          Adnek.trackOrder({ orderId: `D-${Date.now()}`, revenue: 9.9, items: [{ sku: 'MUG-01', price: 9.9 }] })
        }
      />
      <Button title="Handled error" onPress={() => Adnek.trackException(new Error('Handled in the demo'))} />
      <Button
        title="Unhandled rejection"
        onPress={() => {
          void Promise.reject(new Error('Rejected in the demo'));
        }}
      />
      <Button title="Render error" onPress={() => setCrash(true)} />
      <Button
        title={consent ? 'Withdraw consent' : 'Give consent'}
        onPress={() => {
          Adnek.setConsent(!consent);
          setConsent(!consent);
        }}
      />
      <Button title="Send now" onPress={() => void Adnek.flush()} />
      <AdnekErrorBoundary
        fallback={(_, reset) => (
          <Button
            title="Recovered: reset"
            onPress={() => {
              setCrash(false);
              reset();
            }}
          />
        )}
      >
        {crash ? <Crash /> : null}
      </AdnekErrorBoundary>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 24, paddingTop: 64, gap: 8 },
  title: { fontSize: 20, fontWeight: '600', marginBottom: 8 },
});
