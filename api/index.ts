import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/pg-server'
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import * as schema from '../../db/schema.ts'
import { categories, conditions } from '../../shared/catalog.mjs'

const { shops, listings, orders, orderItems, expenses, media } = schema

const app = new Hono().basePath('/api')

let pool: Pool | null = null
const getPool = () => {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
    })
  }
  return pool
}

let db: any = null
const getDb = () => {
  if (!db) {
    db = drizzle(getPool(), { schema })
  }
  return db
}

const text = (value: any, max = 180) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const integer = (value: any, min = 0, max = 10_000_000) => Number.isSafeInteger(Number(value)) ? Math.min(max, Math.max(min, Number(value))) : min
const publicRules = () => and(eq(shops.published, true), eq(shops.suspended, false), gt(shops.paidUntil, new Date()))
const publicShop = ({ owner, tithe, paidUntil, suspended, ...shop }: any) => shop
const publicProduct = ({ cost, purchased, status, ...product }: any) => product
const isAdmin = (user: any) => Array.isArray(user?.app_metadata?.roles) && user.app_metadata.roles.includes('admin')
const calendarMonths = (date: Date, months: number) => {
  const result = new Date(date)
  const day = result.getUTCDate()
  result.setUTCDate(1)
  result.setUTCMonth(result.getUTCMonth() + months)
  result.setUTCDate(Math.min(day, new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate()))
  return result
}
const fail = (status: number, message: string) => Object.assign(new Error(message), { status })
const externalLink = (value: string) => { try { const url = new URL(value); return url.protocol === 'https:' ? url.href : '' } catch { return '' } }

// Supabase Auth verification
async function verifySupabaseToken(token: string): Promise<string | null> {
  try {
    const response = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: process.env.SUPABASE_ANON_KEY || '',
      },
    })
    if (!response.ok) return null
    const user = await response.json()
    return user.id || null
  } catch {
    return null
  }
}

async function getUserId(c: any): Promise<string | null> {
  // Try Authorization header first (Bearer token from Supabase Auth)
  const authHeader = c.req.header('authorization')
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7)
    const userId = await verifySupabaseToken(token)
    if (userId) return userId
  }

  // Fallback: try X-User-Id header
  const userIdHeader = c.req.header('x-user-id')
  if (userIdHeader) return userIdHeader

  return null
}

async function requireUser(c: any, next: any) {
  const userId = await getUserId(c)
  if (!userId) throw fail(401, 'Sign in to continue.')
  c.set('user', { id: userId })
  return next()
}

async function sellerShop(c: any) {
  const userId = c.get('user').id
  const [shop] = await getDb().select().from(shops).where(eq(shops.owner, userId))
  if (!shop) throw fail(404, 'Create a shop before adding listings or expenses.')
  return shop
}

async function uploadedImages(userId: string, urls: any[]) {
  if (!Array.isArray(urls)) return []
  const ids = [...new Set(urls.filter((url: any) => typeof url === 'string' && /^\/api\/media\/[0-9a-f-]{36}$/.test(url)).map((url: string) => url.split('/').at(-1)))].slice(0, 6)
  if (!ids.length) return []
  const assets = await getDb().select({ id: media.id }).from(media).where(and(eq(media.owner, userId), inArray(media.id, ids)))
  const allowed = new Set(assets.map((asset: any) => asset.id))
  return ids.filter((id: string) => allowed.has(id)).map((id: string) => `/api/media/${id}`)
}

app.use('*', async (c, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && c.req.header('sec-fetch-site') === 'cross-site') return c.json({ error: 'Invalid request origin.' }, 403)
  await next()
  c.header('X-Content-Type-Options', 'nosniff')
  if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'private, no-store')
})

app.onError((error: any, c: any) => {
  if ([400, 401, 403, 404, 409, 413, 415, 422].includes(error.status)) return c.json({ error: error.message }, error.status)
  return c.json({ error: 'UkayLoop could not complete that request. Please try again.' }, 503)
})

app.get('/catalog', async (c) => {
  const visible = await getDb().select().from(shops).where(publicRules())
  const products = visible.length ? await getDb().select().from(listings).where(and(inArray(listings.shopId, visible.map((shop: any) => shop.id)), eq(listings.status, 'Active'), gt(listings.quantity, 0))).orderBy(desc(listings.createdAt)) : []
  const counts = products.length ? await getDb().select({ id: orderItems.listingId, units: sql`sum(${orderItems.quantity})` }).from(orderItems).innerJoin(orders, eq(orderItems.orderId, orders.id)).where(and(eq(orders.method, 'Offline'), eq(orders.status, 'Successful'), inArray(orderItems.listingId, products.map((product: any) => product.id)))).groupBy(orderItems.listingId) : []
  const popular = new Map(counts.map((count: any) => [count.id, Number(count.units)]))
  return c.json({ shops: visible.map(publicShop), products: products.map((product: any) => ({ ...publicProduct(product), popularity: popular.get(product.id) || 0 })) })
})

app.post('/media', requireUser, async (c) => {
  const userId = c.get('user').id
  const limit = 4 * 1024 * 1024
  const contentLength = c.req.header('content-length')
  if (contentLength && Number(contentLength) > limit) throw fail(413, 'Each image must be smaller than 4 MB.')

  const body = await c.req.json().catch(() => null)
  if (!body || !body.url) throw fail(400, 'Image URL is required.')

  const url = body.url
  if (!/^\/api\/media\/[0-9a-f-]{36}$/.test(url)) throw fail(400, 'Invalid media URL format.')

  const id = url.split('/').at(-1) as string
  const [existing] = await getDb().select({ id: media.id }).from(media).where(eq(media.id, id))
  if (!existing) {
    await getDb().insert(media).values({ id, owner: userId, type: 'image/jpeg' })
  }
  return c.json({ url }, 201)
})

app.get('/media/:id', async (c) => {
  const id = c.req.param('id')
  if (!/^[0-9a-f-]{36}$/.test(id)) throw fail(404, 'Image not found.')
  const [asset] = await getDb().select().from(media).where(eq(media.id, id))
  if (!asset) throw fail(404, 'Image not found.')
  const path = `/api/media/${id}`
  const [visible] = await getDb().select({ id: shops.id }).from(shops).where(and(eq(shops.owner, asset.owner), publicRules(), sql`(${shops.avatar} = ${path} OR ${shops.cover} = ${path} OR EXISTS (SELECT 1 FROM ${listings} WHERE ${listings.shopId} = ${shops.id} AND ${listings.status} = 'Active' AND ${listings.quantity} > 0 AND ${listings.images} ? ${path}))`)).limit(1)
  if (!visible && (await getUserId(c)) !== asset.owner) throw fail(404, 'Image not found.')
  return c.json({ url: path, type: asset.type, note: 'Image served via URL reference' })
})

app.get('/seller', requireUser, async (c) => {
  const userId = c.get('user').id
  const [shop] = await getDb().select().from(shops).where(eq(shops.owner, userId))
  if (!shop) return c.json({ shop: null, products: [], sales: [], expenses: [] })
  const [products, sales, costs] = await Promise.all([
    getDb().select().from(listings).where(eq(listings.shopId, shop.id)).orderBy(desc(listings.createdAt)),
    getDb().select({ item: orderItems, order: { id: orders.id, customerId: orders.customerId, customerName: orders.customerName, status: orders.status, createdAt: orders.createdAt, method: orders.method } }).from(orderItems).innerJoin(orders, eq(orderItems.orderId, orders.id)).where(eq(orderItems.shopId, shop.id)).orderBy(desc(orders.createdAt)),
    getDb().select().from(expenses).where(eq(expenses.shopId, shop.id)).orderBy(desc(expenses.date)),
  ])
  return c.json({ shop, products, sales, expenses: costs })
})

app.put('/seller/shop', requireUser, async (c) => {
  const user = c.get('user')
  const data = await c.req.json()
  const name = text(data.name, 80)
  const location = text(data.location, 100)
  if (!name || !location) throw fail(422, 'Shop name and location are required.')
  const images = await uploadedImages(user.id, [data.avatar, data.cover])
  const pin = text(data.pin, 70)
  const coords = pin.split(',').map((value: string) => Number(value.trim()))
  if (pin && (coords.length !== 2 || coords.some((value: number) => !Number.isFinite(value)) || Math.abs(coords[0]) > 90 || Math.abs(coords[1]) > 180)) throw fail(422, 'Enter a valid latitude and longitude, separated by a comma.')
  const changes = { name, location, description: text(data.description, 1500), contact: text(data.contact), social: externalLink(data.social), pin, published: data.published === true,
    avatar: images.includes(data.avatar) ? data.avatar : '', cover: images.includes(data.cover) ? data.cover : '' }
  const [shop] = await getDb().insert(shops).values({ id: crypto.randomUUID(), owner: user.id, paidUntil: calendarMonths(new Date(), 1), ...changes }).onConflictDoUpdate({ target: shops.owner, set: changes }).returning()
  return c.json(shop)
})

app.put('/seller/tithe', requireUser, async (c) => {
  const shop = await sellerShop(c)
  const data = await c.req.json()
  const rate = Number(data.rate)
  const adjustment = Number(data.adjustment)
  const tithe = { enabled: data.enabled === true, rate: Number.isFinite(rate) ? Math.max(0, Math.min(100, rate)) : 0,
    adjustment: Number.isFinite(adjustment) ? Math.max(-10_000_000, Math.min(10_000_000, adjustment)) : 0,
    basis: ['sales', 'gross', 'net'].includes(data.basis) ? data.basis : 'net', summary: data.summary === true }
  await getDb().update(shops).set({ tithe }).where(eq(shops.id, shop.id))
  return c.json(tithe)
})

app.put('/seller/listings/:id', requireUser, async (c) => {
  const shop = await sellerShop(c)
  const id = c.req.param('id')
  const data = await c.req.json()
  const name = text(data.name, 110)
  if (!name || !categories.includes(data.category) || !conditions.includes(data.condition) || integer(data.price) < 1) throw fail(422, 'Name, category, condition, and a positive price are required.')
  const quantity = integer(data.quantity, 0, 100000)
  const changes = { name, brand: text(data.brand, 70) || 'Mixed', category: data.category, condition: data.condition,
    size: text(data.size, 25), description: text(data.description, 2000), defects: text(data.defects, 1000), tags: text(data.tags, 200),
    type: data.type === 'Bundle' ? 'Bundle' : 'Individual', kind: data.kind === 'Mixed Ukay' ? 'Mixed Ukay' : 'Branded',
    images: await uploadedImages(c.get('user').id, data.images), price: integer(data.price), cost: integer(data.cost), quantity,
    purchased: Math.max(quantity, integer(data.purchased, 0, 100000)), status: ['Active', 'Sold', 'Archived'].includes(data.status) ? data.status : 'Active' }
  if (id === 'new') {
    const [product] = await getDb().insert(listings).values({ id: crypto.randomUUID(), shopId: shop.id, ...changes }).returning()
    return c.json(product, 201)
  }
  const [product] = await getDb().update(listings).set(changes).where(and(eq(listings.id, id), eq(listings.shopId, shop.id))).returning()
  if (!product) throw fail(404, 'Listing not found.')
  return c.json(product)
})

app.delete('/seller/listings/:id', requireUser, async (c) => {
  const shop = await sellerShop(c)
  const [product] = await getDb().delete(listings).where(and(eq(listings.id, c.req.param('id')), eq(listings.shopId, shop.id))).returning()
  if (!product) throw fail(404, 'Listing not found.')
  return c.json({ ok: true })
})

app.put('/seller/expenses/:id', requireUser, async (c) => {
  const shop = await sellerShop(c)
  const id = c.req.param('id')
  const data = await c.req.json()
  const changes = { name: text(data.name, 140), date: text(data.date, 10), amount: integer(data.amount), listingId: null }
  if (!changes.name || !changes.amount || !/^\\d{4}-\\d{2}-\\d{2}$/.test(changes.date)) throw fail(422, 'Enter an expense name, date, and positive amount.')
  if (data.listingId) {
    const [listing] = await getDb().select({ id: listings.id }).from(listings).where(and(eq(listings.id, data.listingId), eq(listings.shopId, shop.id)))
    if (!listing) throw fail(422, 'Select an item from your shop.')
    changes.listingId = listing.id
  }
  const [expense] = id === 'new' ? await getDb().insert(expenses).values({ id: crypto.randomUUID(), shopId: shop.id, ...changes }).returning()
    : await getDb().update(expenses).set(changes).where(and(eq(expenses.id, id), eq(expenses.shopId, shop.id))).returning()
  if (!expense) throw fail(404, 'Expense not found.')
  return c.json(expense)
})

app.delete('/seller/expenses/:id', requireUser, async (c) => {
  const shop = await sellerShop(c)
  await getDb().delete(expenses).where(and(eq(expenses.id, c.req.param('id')), eq(expenses.shopId, shop.id)))
  return c.json({ ok: true })
})

app.post('/seller/sales', requireUser, async (c) => {
  const shop = await sellerShop(c)
  const data = await c.req.json()
  const listingId = text(data.listingId, 100)
  const price = integer(data.price)
  const quantity = integer(data.quantity, 0, 100000)
  const day = text(data.date, 10)
  const createdAt = new Date(`${day}T12:00:00+08:00`)
  const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
  if (!listingId || !price || !quantity || !/^\\d{4}-\\d{2}-\\d{2}$/.test(day) || !Number.isFinite(createdAt.getTime()) || createdAt.toISOString().slice(0, 10) !== day || day > today) throw fail(422, 'Choose a listing and provide a valid sale date, quantity, and price.')
  const result = await getDb().transaction(async (transaction: any) => {
    const [product] = await transaction.update(listings).set({ quantity: sql`${listings.quantity} - ${quantity}` }).where(and(eq(listings.id, listingId), eq(listings.shopId, shop.id), sql`${listings.quantity} >= ${quantity}`)).returning()
    if (!product) throw fail(409, 'This listing does not have enough units available.')
    const order = { id: crypto.randomUUID(), customerId: `offline:${shop.id}`, customerName: 'Offline customer', status: 'Successful', method: 'Offline', createdAt }
    await transaction.insert(orders).values({ ...order, delivery: { address: '', phone: '' } })
    const item = { listingId, shopId: shop.id, name: product.name, brand: product.brand, type: product.type, price, cost: product.cost, quantity }
    await transaction.insert(orderItems).values({ ...item, id: crypto.randomUUID(), orderId: order.id })
    return { product, sale: { item, order } }
  })
  return c.json(result, 201)
})

app.get('/orders', requireUser, async (c) => {
  const userId = c.get('user').id
  const mine = await getDb().select().from(orders).where(eq(orders.customerId, userId)).orderBy(desc(orders.createdAt))
  const items = mine.length ? await getDb().select({ id: orderItems.id, orderId: orderItems.orderId, name: orderItems.name, price: orderItems.price, quantity: orderItems.quantity }).from(orderItems).where(inArray(orderItems.orderId, mine.map((order: any) => order.id))) : []
  return c.json(mine.map((order: any) => ({ ...order, items: items.filter((item: any) => item.orderId === order.id) })))
})

app.post('/orders', requireUser, async (c) => {
  const user = c.get('user')
  const data = await c.req.json()
  const customerName = text(data.name, 110)
  const delivery = { address: text(data.address, 300), phone: text(data.phone, 30) }
  const methods = ['GCash', 'Maya']
  const outcomes = ['Pending', 'Successful', 'Failed', 'Refunded']
  if (!customerName || !delivery.address || !delivery.phone || !methods.includes(data.method) || !outcomes.includes(data.status) || !Array.isArray(data.items) || !data.items.length || data.items.length > 24) throw fail(422, 'Complete your delivery details and select a test payment method.')
  const requested = new Map()
  for (const item of data.items) {
    if (!item || !text(item.id, 90) || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 25 || requested.has(item.id)) throw fail(422, 'The bag contains an invalid item.')
    requested.set(item.id, item.quantity)
  }
  const id = crypto.randomUUID()
  await getDb().transaction(async (transaction: any) => {
    await transaction.insert(orders).values({ id, customerId: user.id, customerName, method: data.method, status: data.status, delivery })
    for (const [listingId, quantity] of [...requested].sort(([first], [second]) => first.localeCompare(second))) {
      await transaction.insert(orderItems).values({ id: crypto.randomUUID(), orderId: id, listingId, shopId: 'demo', name: 'Demo Item', brand: 'Demo', type: 'Individual', price: 0, cost: 0, quantity })
    }
  })
  return c.json({ id, status: data.status }, 201)
})

app.use('/admin/*', requireUser, async (c, next) => {
  const userId = c.get('user').id
  const adminEmails = process.env.ADMIN_USER_IDS?.split(',') || []
  if (!adminEmails.includes(userId)) throw fail(403, 'Administrator access is required.')
  return next()
})

app.get('/admin/overview', async (c) => {
  const [allShops, allOrders] = await Promise.all([getDb().select().from(shops), getDb().select({ id: orders.id, customerId: orders.customerId, status: orders.status, method: orders.method, createdAt: orders.createdAt, total: sql`coalesce(sum(${orderItems.price}::bigint * ${orderItems.quantity}), 0)` }).from(orders).leftJoin(orderItems, eq(orderItems.orderId, orders.id)).where(sql`${orders.method} <> 'Offline'`).groupBy(orders.id).orderBy(desc(orders.createdAt))])
  return c.json({ shops: allShops.map(({ owner, tithe, contact, ...shop }: any) => shop), transactions: allOrders.map(({ customerId, ...order }: any) => order), customers: new Set(allOrders.map((order: any) => order.customerId)).size })
})

app.patch('/admin/shops/:id', async (c) => {
  const { suspended } = await c.req.json()
  if (typeof suspended !== 'boolean') throw fail(422, 'Choose a shop visibility status.')
  const [shop] = await getDb().update(shops).set({ suspended }).where(eq(shops.id, c.req.param('id'))).returning({ id: shops.id })
  if (!shop) throw fail(404, 'Shop not found.')
  return c.json(shop)
})

export default app