const RevenueCatUI = {
  presentPaywall: jest.fn(async () => "CANCELLED"),
  presentPaywallIfNeeded: jest.fn(async () => "CANCELLED"),
  presentCustomerCenter: jest.fn(async () => {}),
  // Embedded paywall view; tests read its callback props from mock.calls.
  Paywall: jest.fn(() => null),
};

module.exports = {
  __esModule: true,
  default: RevenueCatUI,
  PAYWALL_RESULT: {
    PURCHASED: "PURCHASED",
    RESTORED: "RESTORED",
    CANCELLED: "CANCELLED",
    NOT_PRESENTED: "NOT_PRESENTED",
  },
};
