const cloud = require('wx-server-sdk')

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV
})

const db = cloud.database()
const _ = db.command

exports.main = async (event, context) => {
  const { action } = event

  try {
    if (action === 'fixWinGames') {
      const MAX_LIMIT = 100
      const result = {
        total: 0,
        updated: 0,
        errors: []
      }

      let skip = 0
      let hasMore = true

      while (hasMore) {
        const users = await db.collection('users')
          .skip(skip)
          .limit(MAX_LIMIT)
          .get()

        if (users.data.length === 0) {
          hasMore = false
          break
        }

        result.total += users.data.length

        for (const user of users.data) {
          try {
            const endedRooms = await db.collection('rooms')
              .where({
                status: 1,
                'members.userId': user._openid
              })
              .get()

            let winGames = 0
            let drawGames = 0
            for (const room of endedRooms.data) {
              const member = room.members.find(m => m.userId === user._openid)
              if (member) {
                const score = Number(member.score) || 0
                if (score > 0) {
                  winGames++
                } else if (score === 0) {
                  drawGames++
                }
              }
            }

            await db.collection('users').doc(user._id).update({
              data: {
                winGames: winGames,
                drawGames: drawGames
              }
            })

            result.updated++
          } catch (err) {
            result.errors.push({
              userId: user._id,
              error: err.message || String(err)
            })
          }
        }

        skip += MAX_LIMIT

        if (users.data.length < MAX_LIMIT) {
          hasMore = false
        }
      }

      return {
        success: true,
        result
      }
    }

    return {
      success: false,
      message: '未知的 action'
    }
  } catch (e) {
    console.error(e)
    return {
      success: false,
      error: e
    }
  }
}
