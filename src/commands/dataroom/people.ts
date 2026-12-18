import type { RoomPerson } from '../../client'
import { buildContext } from '../../context'
import * as output from '../../output'

function personLine(person: RoomPerson): string {
  return `  ${[person.fullName, output.colors.dim(person.email)].filter(Boolean).join('  ')}`
}

/** `mage people`: everyone in the room you can see, the deal team first, since only they can own a request. */
export async function peopleCommand(opts: { apiUrl?: string; json?: boolean }): Promise<void> {
  const { client, roomId } = await buildContext(opts)
  const people = (await client.listPeople(roomId)).map(({ id, fullName, email, dealTeam }) => ({
    id,
    fullName,
    email,
    dealTeam,
  }))

  if (opts.json) {
    output.printJson(people)
    return
  }
  for (const [heading, group] of [
    ['Deal team', people.filter((person) => person.dealTeam)],
    ['Data room only', people.filter((person) => !person.dealTeam)],
  ] as const) {
    if (group.length === 0) continue
    output.out(output.colors.bold(heading))
    for (const person of group) output.out(personLine(person))
  }
  output.info('\nGive a request to someone on the deal team with: mage requests edit <request> --owner <name or email>')
}
