import crypto from 'node:crypto';

const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest();
}

function safeEqual(a, b) {
  const bufA = sha256Buffer(a);
  const bufB = sha256Buffer(b);
  return crypto.timingSafeEqual(bufA, bufB);
}

function toBase64Url(input) {
  return Buffer.from(input, 'utf8').toString('base64url');
}

function fromBase64Url(input) {
  return Buffer.from(input, 'base64url').toString('utf8');
}

export function createAuthService(config, options = {}) {
  const { now = () => Date.now(), tokenTtlMs = DEFAULT_TOKEN_TTL_MS } = options;

  const adminUsername = config.adminUsername || 'admin72';
  const adminPassword = config.adminPassword || 'schizoid@27';
  const signingSecret =
    config.adminJwtSecret ||
    crypto
      .createHash('sha256')
      .update(`schizoid-radio-session:${adminUsername}:${adminPassword}`)
      .digest('hex');

  function sign(data) {
    return crypto.createHmac('sha256', signingSecret).update(data).digest('base64url');
  }

  function validateCredentials(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string') {
      return false;
    }
    return safeEqual(username.trim(), adminUsername) && safeEqual(password, adminPassword);
  }

  function issueToken(username = adminUsername) {
    const issuedAt = now();
    const expiresAt = issuedAt + tokenTtlMs;
    const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = toBase64Url(
      JSON.stringify({
        sub: username,
        role: 'admin',
        iat: issuedAt,
        exp: expiresAt,
      })
    );
    const signature = sign(`${header}.${payload}`);

    return {
      token: `${header}.${payload}.${signature}`,
      user: {
        username,
        role: 'admin',
      },
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  function verifyToken(token) {
    if (!token || typeof token !== 'string') {
      return null;
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
      return null;
    }

    const [header, payload, signature] = parts;
    const expectedSig = sign(`${header}.${payload}`);

    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    try {
      const decoded = JSON.parse(fromBase64Url(payload));
      if (!decoded || decoded.role !== 'admin' || typeof decoded.exp !== 'number') {
        return null;
      }
      if (decoded.exp <= now()) {
        return null;
      }
      return decoded;
    } catch {
      return null;
    }
  }

  function requireAdmin(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) {
      return res.status(401).json({ error: 'Sesión de administrador requerida.' });
    }

    const session = verifyToken(match[1].trim());
    if (!session) {
      return res.status(401).json({ error: 'Token de administrador inválido o expirado.' });
    }

    req.admin = {
      username: session.sub,
      role: session.role,
      expiresAt: new Date(session.exp).toISOString(),
    };
    return next();
  }

  return {
    validateCredentials,
    issueToken,
    verifyToken,
    requireAdmin,
  };
}
