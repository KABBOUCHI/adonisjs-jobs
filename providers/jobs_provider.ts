import type { ApplicationService } from '@adonisjs/core/types'
import { fsReadAll, importDefault, slash } from '@poppinss/utils'
import { fileURLToPath } from 'node:url'
import { basename, extname, relative } from 'node:path'
import { Job, defineConfig } from '../index.js'
import { RouteGroup } from '@adonisjs/core/http'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { Context, appRouter, rejectNonJsonPost } from '@queuedash/api'
import { Queue as BullmqQueue } from 'bullmq'
import { Dispatcher } from '../src/dispatcher.js'
import ClosureJob from '../src/jobs/closure_job.js'

const JS_MODULES = ['.js', '.cjs', '.mjs']

/**
 * Must match the @queuedash/api version in package.json: the client calls
 * that version's tRPC API.
 */
const QUEUEDASH_VERSION = '4.2.1'

const dashboardHtml = (baseUrl: string) => {
  const initialState = JSON.stringify({ apiUrl: `${baseUrl}/trpc`, basename: baseUrl })
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')

  return /* HTML */ `<!doctype html>
    <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <style>
          html,
          body {
            margin: 0;
            min-height: 100%;
          }
          #root {
            min-height: 100vh;
          }
        </style>
        <title>QueueDash App</title>
      </head>
      <body>
        <div id="root"></div>
        <script>
          window.__INITIAL_STATE__ = ${initialState}
        </script>
        <link
          rel="stylesheet"
          href="https://unpkg.com/@queuedash/ui@${QUEUEDASH_VERSION}/dist/styles.css"
        />
        <script
          type="module"
          src="https://unpkg.com/@queuedash/client@${QUEUEDASH_VERSION}/dist/main.mjs"
        ></script>
      </body>
    </html>`
}

export default class JobsProvider {
  constructor(protected app: ApplicationService) {}

  async boot() {
    const jobs: Record<string, typeof Job> = {
      ClosureJob,
    }
    const jobsFiles = await fsReadAll(this.app.relativePath('app/jobs'), {
      pathType: 'url',
      ignoreMissingRoot: true,
      filter: (filePath: string) => {
        const ext = extname(filePath)

        if (basename(filePath).startsWith('_')) {
          return false
        }

        if (JS_MODULES.includes(ext)) {
          return true
        }

        if (ext === '.ts' && !filePath.endsWith('.d.ts')) {
          return true
        }

        return false
      },
    })

    for (let file of jobsFiles) {
      if (file.endsWith('.ts')) {
        file = file.replace(/\.ts$/, '.js')
      }

      const relativeFileName = slash(
        relative(this.app.relativePath('app/jobs'), fileURLToPath(file))
      )

      const jobClass = (await importDefault(() => import(file), relativeFileName)) as typeof Job
      jobClass.app = this.app
      jobs[jobClass.name] = jobClass
    }

    const router = await this.app.container.make('router')
    const config = this.app.config.get<ReturnType<typeof defineConfig>>('jobs', {})

    const queues = config.queues.reduce(
      (acc, name) => {
        const queue = new BullmqQueue(name, {
          ...(config.queueOptions || {}),
          connection: config.connection,
          defaultJobOptions: config.options,
        })

        acc[name] = queue

        return acc
      },
      {} as Record<string, BullmqQueue>
    )

    this.app.terminating(async () => {
      for (const queueName in queues) {
        await queues[queueName].close()
      }
    })

    this.app.container.singleton('jobs.list', () => jobs)
    this.app.container.singleton('jobs.queues', () => queues)
    this.app.container.singleton('jobs.dispatcher', () => new Dispatcher(this.app))

    router.jobs = (baseUrl: string = '/jobs') => {
      baseUrl = baseUrl.startsWith('/') ? baseUrl : '/' + baseUrl
      baseUrl = baseUrl.replace(/\/$/, '')

      // One context for the dashboard's lifetime: @queuedash/api caches its
      // queue registry per context object.
      const ctx: Context = {
        queues: Object.keys(queues).map((displayName) => ({
          queue: queues[displayName],
          displayName,
          type: 'bullmq' as const,
        })),
      }

      return router.group(() => {
        router.get(baseUrl, async ({ response }) => {
          response.header('Content-Type', 'text/html')

          return dashboardHtml(baseUrl)
        })

        router.any(`${baseUrl}/trpc/*`, async ({ request, response }) => {
          const url = new URL(request.completeUrl(true))
          const headers = new Headers()
          for (const [key, value] of Object.entries(request.headers())) {
            if (Array.isArray(value)) value.forEach((item) => headers.append(key, item))
            else if (value !== undefined) headers.set(key, value)
          }

          const method = request.method()
          const req = new Request(url, {
            method,
            headers,
            // The bodyparser has already read the request stream; tRPC parses
            // the raw JSON it kept.
            body: method === 'GET' || method === 'HEAD' ? undefined : (request.raw() ?? undefined),
          })

          const res =
            rejectNonJsonPost(req) ??
            (await fetchRequestHandler({
              endpoint: url.pathname.split('/trpc/')[0] + '/trpc',
              router: appRouter,
              req,
              createContext: () => ctx,
            }))

          res.headers.forEach((value, key) => response.header(key, value))
          response.status(res.status)
          response.send(await res.text())
        })

        router.get(`${baseUrl}/*`, async ({ response }) => {
          response.header('Content-Type', 'text/html')

          return dashboardHtml(baseUrl)
        })
      })
    }
  }
}

declare module '@adonisjs/core/http' {
  interface Router {
    jobs: (pattern?: string) => RouteGroup
  }
}

declare module '@adonisjs/core/types' {
  export interface ContainerBindings {
    'jobs.list': Record<string, typeof Job>
    'jobs.queues': Record<string, BullmqQueue>
    'jobs.dispatcher': Dispatcher
  }
}
