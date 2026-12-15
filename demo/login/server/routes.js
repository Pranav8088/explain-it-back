// HTTP routes. POST /api/login runs a rate limit, then input validation, then the controller.
import { rateLimit } from './middleware/rateLimit.js';
import { validateLogin } from './middleware/validateLogin.js';
import { loginController } from './controllers/authController.js';

export function registerRoutes(router) {
  router.post('/api/login', rateLimit, validateLogin, loginController);
}
