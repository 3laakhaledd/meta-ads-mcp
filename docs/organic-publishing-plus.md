# Organic publishing plus (30 tools)

Added in `src/tools/organic-publishing-plus.ts`. Same safety model as the original organic publishing tools:
every write returns a preview first (zero Meta writes), needs explicit human approval with a single-use,
content-bound `approval_token` + `confidence=approved`, never retries automatically and never returns tokens.
State (approvals, IG drafts, pending FB video uploads) is container-local and separate from the original tools.

## Instagram
| Tool | Type | What it does |
|---|---|---|
| publish_instagram_carousel | write | 2-10 images/videos, caption, alt text + user tags per image, location, up to 3 collaborators |
| publish_instagram_story | write | IMAGE or VIDEO Story |
| publish_instagram_post_with_options | write | IMAGE/REELS with alt text, user tags, location, collaborators, cover_url or thumb_offset, audio_name, share_to_feed |
| check_instagram_draft | read | Processing status of a pending container or carousel draft |
| publish_instagram_draft | write | Publish a pending container/carousel draft once FINISHED (fresh approval) |
| get_instagram_publishing_limit | read | 24h API publishing quota |
| get_instagram_media_insights | read | Reach, likes, comments, shares, saved, total_interactions, views |
| list_instagram_comments | read | Comments + replies on a media item |
| post_instagram_comment | write | Comment on own media (first comment / hashtags) |
| reply_instagram_comment | write | Reply to a comment on own media |
| hide_instagram_comment | write | Hide/unhide a comment |
| delete_instagram_comment | write | Delete a comment (irreversible) |

Instagram has no native API scheduling: schedule IG from the ClickUp workflow and call the publish tool on the day.

## Facebook Page
| Tool | Type | What it does |
|---|---|---|
| publish_facebook_multi_photo_post | write | 2-10 photos in one feed post |
| schedule_facebook_post | write | Native scheduling (10 min to 30 days): text, link, 1 photo or 2-10 photos |
| list_facebook_scheduled_posts | read | Upcoming scheduled posts |
| get_facebook_post | read | One post: state, scheduled time, permalink |
| reschedule_facebook_post | write | Move a scheduled post |
| publish_facebook_scheduled_post_now | write | Publish a scheduled post immediately |
| cancel_facebook_scheduled_post | write | Delete a not-yet-published scheduled post |
| edit_facebook_post | write | Replace a post's message |
| delete_facebook_post | write | Delete a post (irreversible) |
| comment_on_facebook_post | write | Comment as the Page on its own post/photo/video |
| reply_to_facebook_comment | write | Reply as the Page to a comment |
| get_facebook_post_engagement | read | Reactions, comments, shares (+ optional insights metrics) |
| publish_facebook_video | write | Regular (non-Reel) video post, optional scheduling |
| publish_facebook_photo_story | write | Photo Story |
| publish_facebook_video_story | write | Video Story |
| schedule_facebook_reel | write | Scheduled public Reel with optional cover |
| get_facebook_video_upload_status | read | Phases of a video story / scheduled Reel upload |
| finish_facebook_video_upload | write | Finish the same pending video story / scheduled Reel (fresh approval) |

Times accept unix seconds or ISO-8601 with a timezone (`2026-12-10T18:00:00+03:00`). Naive times are rejected.

Required Meta permissions (already used by the existing tools plus): `pages_manage_posts`, `pages_read_engagement`,
`pages_manage_engagement` (comments), `read_insights` (FB insights), `instagram_basic`, `instagram_content_publish`,
`instagram_manage_comments`, `instagram_manage_insights`.
