#!/usr/bin/env node
import * as output from './output'
import { messageFor, program } from './program'

program.parseAsync(process.argv).catch((err) => {
  output.printError(messageFor(err))
  process.exitCode = 1
})
