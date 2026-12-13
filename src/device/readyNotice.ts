/** Local notification when the JS process is still alive. Resume-on-open covers a killed app. */
export function notifyReady(title: string, body: string): void {
  const moduleName = "expo-notifications";
  void import(moduleName).then(async (mod) => {
    const notifications = mod as {
      requestPermissionsAsync?: () => Promise<unknown>;
      scheduleNotificationAsync?: (input: { content: { title: string; body: string }; trigger: null }) => Promise<unknown>;
    };
    await notifications.requestPermissionsAsync?.();
    await notifications.scheduleNotificationAsync?.({ content: { title, body }, trigger: null });
  }).catch(() => undefined);
}
