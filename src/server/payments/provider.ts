export type CheckoutProvider = {
  id: string;
  start(): { providerReference: string };
};

// Every checkout starts here: "sandbox" means SasPay has not opened a
// session yet. startSaspayPayment then creates the hosted checkout.
const sandboxProvider: CheckoutProvider = {
  id: 'sandbox',
  start() {
    return { providerReference: `sandbox_${crypto.randomUUID()}` };
  },
};

export function getCheckoutProvider() {
  return sandboxProvider;
}
