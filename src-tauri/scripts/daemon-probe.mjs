import { pathToFileURL } from 'node:url'

const clientModule = process.argv[2]
if (!clientModule) {
  console.error('missing omp daemon client module')
  process.exit(2)
}

const { probeDaemon } = await import(pathToFileURL(clientModule).href)
const client = await probeDaemon()
if (!client) {
  console.log(JSON.stringify({ available: false, units: [] }))
} else {
  try {
    const result = await client.request({ op: 'list' })
    console.log(JSON.stringify({
      available: true,
      daemonPid: client.welcome.daemon.pid,
      units: result.units,
    }))
  } finally {
    client.close()
  }
}
