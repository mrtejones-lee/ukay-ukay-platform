import { createClient, type User, type Session } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn('Supabase URL or Anon Key not configured. Auth will not work.')
}

export const supabase = createClient(supabaseUrl || '', supabaseAnonKey || '')

export type { User, Session }

let currentUser: User | null = null
let currentSession: Session | null = null

// Listen to auth state changes
supabase.auth.onAuthStateChange((event, session) => {
  currentSession = session
  currentUser = session?.user ?? null
})

export async function getUser(): Promise<User | null> {
  if (currentUser) return currentUser
  try {
    const { data: { user }, error } = await supabase.auth.getUser()
    if (error) throw error
    currentUser = user
    return user
  } catch {
    return null
  }
}

export async function getSession(): Promise<Session | null> {
  if (currentSession) return currentSession
  try {
    const { data: { session }, error } = await supabase.auth.getSession()
    if (error) throw error
    currentSession = session
    return session
  } catch {
    return null
  }
}

export function onAuthChange(callback: (event: string, account: User | null) => void) {
  const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
    currentSession = session
    currentUser = session?.user ?? null
    callback(event, session?.user ?? null)
  })
  return () => { subscription.unsubscribe() }
}

export async function handleAuthCallback() {
  // Supabase handles OAuth callbacks automatically via redirect URLs
  return null
}

export async function login(email: string, password: string) {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) throw error
  currentUser = data.user
  currentSession = data.session
  return data.user
}

export async function signup(email: string, password: string, options?: any) {
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      data: options?.data || {},
    },
  })
  if (error) throw error
  currentUser = data.user
  currentSession = data.session
  return data.user
}

export async function logout() {
  const { error } = await supabase.auth.signOut()
  if (error) throw error
  currentUser = null
  currentSession = null
}

export async function updateUser(updates: any) {
  const { data, error } = await supabase.auth.updateUser(updates)
  if (error) throw error
  currentUser = data.user
  return data.user
}

export async function requestPasswordRecovery(email: string) {
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${window.location.origin}/account/reset-password`,
  })
  if (error) throw error
}

export async function getSettings() {
  // Supabase doesn't have a direct settings endpoint like Netlify
  // Check if OAuth providers are configured
  return { providers: { google: false } }
}

export async function oauthLogin(provider: string) {
  const { error } = await supabase.auth.signInWithOAuth({ provider })
  if (error) throw error
}

export type { User }