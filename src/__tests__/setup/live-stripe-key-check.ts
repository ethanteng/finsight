import { assertNoLiveStripeKey } from './service-key-guard';

// Runs once the test file and the application code it imports have loaded, so
// it also catches a live key that something put back after setup.
beforeAll(() => assertNoLiveStripeKey());
