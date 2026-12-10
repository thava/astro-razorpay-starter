declare namespace App {
  interface Locals {
    // Set by src/middleware.ts on every on-demand request (null = not logged in).
    user: import('./lib/auth').User | null;
  }
}
