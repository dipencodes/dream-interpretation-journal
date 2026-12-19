const React = require("react");

module.exports = {
  NavigationContainer: ({children}) => children,
  createNavigationContainerRef: () => ({
    isReady: () => true,
    navigate: jest.fn(),
  }),
  // Run like the real hook: after render (not during it), with cleanup.
  useFocusEffect: jest.fn((callback) => {
    React.useEffect(() => callback(), [callback]);
  }),
};
