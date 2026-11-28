import { z } from 'zod';

// Configure Zod v4 before any schema module evaluates so strict CSP without 'unsafe-eval'
// never triggers securitypolicyviolation via Function() JIT compilation.
z.config({ jitless: true });
