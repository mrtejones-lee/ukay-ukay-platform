// Simple auth replacement for @netlify/identity
// Works with the Vercel API server's requireUser middleware
// Uses a cookie 'ukay_user_id' to track the signed-in user

export type User = {
  id: string
  email: string
  name?: string
  user_metadata?: Record<string, any>
  app_metadata?: Record<string, any>
}

let currentUser: User | null = null

export async function getUser(): Promise<User | null> {
  if (currentUser) return currentUser
  // Try to read from cookie
  try {
    const cookie = document.cookie
      .split('; ')
      .find(row => row.startsWith('ukay_user_id='))
    if (cookie) {
      const userId = cookie.split('=')[1]
      currentUser = { id: userId, email: '', name: '', user_metadata: {}, app_metadata: {} } as User
    }
  } catch {}
  return currentUser
}

export async function onAuthChange(callback: (event: string, account: User | null) => void) {
  // Simple implementation - just call once with current user
  const user = await getUser()
  callback('login', user)
  return () => {} // unsubscribe
}

export async function handleAuthCallback() {
  // No OAuth callback handling needed for simple auth
  return null
}

export async function login(email: string, password: string) {
  // Call the API to verify credentials (simplified - just set user)
  // In production, you'd verify against Supabase Auth
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  if (!res.ok) throw new Error(await res.text())
  const data = await res.json()
  currentUser = { id: data.userId, email, name: email, user_metadata: {}, app_metadata: {} } as User
  document.cookie = `ukay_user_id=${data.userId}; path=/; max-age=31536000`
  return currentUser
}

export async function signup(email: string, password: string, options?: any) {
  // Simplified - same as login for now
  return login(email, password)
}

export async function logout() {
  currentUser = null
  document.cookie = 'ukay_user_id=; path=/; max-age=0'
}

export async function updateUser(updates: any) {
  if (currentUser) {
    currentUser = { ...currentUser, ...updates }
    return currentUser
  }
  throw new Error('Not signed in')
}

export async function requestPasswordRecovery(email: string) {
  // Simplified - just notify
  console.log('Password recovery requested for', email)
}

export async function getSettings() {
  return { providers: { google: false } }
}

export async function oauthLogin(provider: string) {
  throw new Error(`OAuth provider ${provider} not configured`)
}

export type { User }