
import { useEffect, useRef, useState } from 'react'
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision'
import './App.css'
import { sendReport, type AiSummary, type OtReview } from './api'

type KneeSessionProps = {
  onBack: () => void
  onComplete: (report: KneeSessionReport) => void
}

type SessionStatus =
  | 'ready'
  | 'exercising'
  | 'resting'
  | 'completed'
  | 'paused'

type SetReport = {
  setNumber: number
  repetitions: number
  angles: number[]
  bestAngle: number | null
  averageAngle: number | null
  targetRepetitions: number
}

export type KneeSessionReport = {
  id: string
  patientName: string
  exercise: string
  completedAt: string
  status: 'completed' | 'incomplete'
  targetRepetitionsPerSet: number
  targetSets: number
  extensionThresholdDegrees: number
  returnThresholdDegrees: number
  restSeconds: number
  totalRepetitions: number
  bestExtensionAngle: number | null
  averageExtensionAngle: number | null
  sets: SetReport[]
  repAngles: number[]
  trackingEvents?: {
    timestamp: string
    event: 'legs_detected' | 'legs_not_detected'
    confidence: number | null
  }[]
  dataQualityNote: string
  safetyConfirmation?: {
    spaceClear: boolean
    supportStable: boolean
    cameraReady: boolean
    confirmedAt: string
  }
  patientFeedback: {
    before: { rating: number | null; label: string; comment: string }
    during: { rating: number | null; label: string; comment: string }
    postExercise?: { rating: number | null; label: string; comment: string }
  }
  aiAnalysisInput: {
    safetyConfirmation?: {
      spaceClear: boolean
      supportStable: boolean
      cameraReady: boolean
      confirmedAt: string
    }
    purpose: string
    priorityPatientFeedback: {
      beforeExercise: { rating: number | null; label: string; comment: string }
      duringExercise: { rating: number | null; label: string; comment: string }
      postExercise?: { rating: number | null; label: string; comment: string }
      interpretation: string
    }
    metrics: string[]
    instruction: string
  }
  aiSummary?: AiSummary
  otReview?: OtReview
}


type PosePoint = {
  x: number
  y: number
  visibility?: number
  presence?: number
}

const CONNECTIONS = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24], [23, 25], [25, 27],
  [27, 29], [29, 31], [24, 26], [26, 28], [28, 30], [30, 32],
]

const TARGET_REPS = 5
const TARGET_SETS = 1

// Initial demonstration thresholds. Validate against live readings before relying on them.
const EXTENSION_THRESHOLD = 111
const RETURN_THRESHOLD = 110

// Require several consistent frames to avoid false repetitions.
const REQUIRED_EXTENSION_FRAMES = 3
const REQUIRED_RETURN_FRAMES = 3
const MIN_VISIBILITY = 0.35
const MIN_REP_INTERVAL_MS = 1000

const REST_SETTING_KEY = 'kinetiQ.ot.restSeconds'
const REPORTS_KEY = 'kinetiQ.sessionReports'

function calculateAngle(
  a: PosePoint,
  b: PosePoint,
  c: PosePoint
): number {
  const radians =
    Math.atan2(c.y - b.y, c.x - b.x) -
    Math.atan2(a.y - b.y, a.x - b.x)

  let degrees = Math.abs(radians * (180 / Math.PI))

  if (degrees > 180) {
    degrees = 360 - degrees
  }

  return Math.round(degrees)
}

function speak(message: string) {
  if (!('speechSynthesis' in window)) return

  window.speechSynthesis.cancel()

  const utterance = new SpeechSynthesisUtterance(message)
  utterance.rate = 0.95

  window.speechSynthesis.speak(utterance)
}

function safeReadRestSeconds() {
  const value = Number(
    localStorage.getItem(REST_SETTING_KEY) || 45
  )

  return Number.isFinite(value)
    ? Math.max(5, Math.min(300, value))
    : 45
}

function getMedian(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

// MediaPipe may provide visibility and presence confidence separately.
// Use whichever signal is available instead of treating a missing visibility
// field as zero confidence.
function getLandmarkConfidence(point: PosePoint | undefined) {
  if (!point) return 0
  const values = [point.visibility, point.presence].filter(
    (value): value is number =>
      typeof value === 'number' && Number.isFinite(value)
  )
  return values.length ? Math.max(...values) : 0
}

function painLabel(score: number) {
  if (score === 0) return 'No pain'
  if (score <= 2) return 'Mild'
  if (score <= 4) return 'Moderate'
  if (score <= 7) return 'Severe'
  if (score <= 9) return 'Very severe'
  return 'Worst pain'
}

function KneeSession({ onComplete, onBack }: KneeSessionProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const landmarkerRef = useRef<PoseLandmarker | null>(null)

  const phaseRef = useRef<'bent' | 'extended'>('bent')
  const peakAngleRef = useRef(0)
  const lastRepTimeRef = useRef(0)

  const sessionStatusRef = useRef<SessionStatus>('ready')
  const repAnglesRef = useRef<number[]>([])
  const completionSentRef = useRef(false)

  // Tracking stability refs
  const latestLandmarksRef = useRef<PosePoint[] | null>(null)
  const trackedLegRef = useRef<number[] | null>(null)
  const angleHistoryRef = useRef<number[]>([])
  const extensionFramesRef = useRef(0)
  const returnFramesRef = useRef(0)
  const setNumberRef = useRef(1)

  const [cameraOn, setCameraOn] = useState(false)
  const [trackingStatus, setTrackingStatus] = useState('Waiting for camera')
  const [error, setError] = useState('')
  const [sessionStatus, setSessionStatus] = useState<SessionStatus>('ready')
  const [beforeFeeling, setBeforeFeeling] = useState<number | null>(null)
  const [beforeComment, setBeforeComment] = useState('')
  const [workflowStage, setWorkflowStage] = useState<'pre' | 'safety' | 'exercise' | 'post'>('pre')
  const [safetyChecks, setSafetyChecks] = useState([false, false, false])
  const [safetyConfirmedAt, setSafetyConfirmedAt] = useState<string | null>(null)
  const [duringFeeling, setDuringFeeling] = useState<number | null>(null)
  const [duringComment, setDuringComment] = useState('')
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false)

  const [repetitions, setRepetitions] = useState(0)
  const [setNumber, setSetNumber] = useState(1)
  const [kneeAngle, setKneeAngle] = useState<number | null>(null)
  const [trackedLegLabel, setTrackedLegLabel] = useState('Not selected')

  const [restDuration] = useState(safeReadRestSeconds)
  const [restRemaining, setRestRemaining] = useState(safeReadRestSeconds)

  const [movementMessage, setMovementMessage] = useState(
    'Position yourself sideways to the camera.'
  )

   const [, setRepAngles] = useState<number[]>([])
  const [setReports, setSetReports] = useState<SetReport[]>([])
  const [restPhase, setRestPhase] = useState<'set' | 'exercise'>('set')

  // Keep the current set number available to the camera callback.
  setNumberRef.current = setNumber

  function updateStatus(status: SessionStatus) {
    sessionStatusRef.current = status
    setSessionStatus(status)
  }

  function resetTrackingCounters() {
    angleHistoryRef.current = []
    extensionFramesRef.current = 0
    returnFramesRef.current = 0
    peakAngleRef.current = 0
  }

  // A tracking interruption must never complete a repetition.
  function resetMovementPhaseAfterTrackingLoss() {
    phaseRef.current = 'bent'
    resetTrackingCounters()
  }

  function chooseVisibleLeg(landmarks: PosePoint[]) {
    const leftVisibility = Math.min(
      getLandmarkConfidence(landmarks[23]),
      getLandmarkConfidence(landmarks[25]),
      getLandmarkConfidence(landmarks[27])
    )

    const rightVisibility = Math.min(
      getLandmarkConfidence(landmarks[24]),
      getLandmarkConfidence(landmarks[26]),
      getLandmarkConfidence(landmarks[28])
    )

    if (Math.max(leftVisibility, rightVisibility) < MIN_VISIBILITY) {
      return null
    }

    return leftVisibility >= rightVisibility
      ? { indices: [23, 25, 27], label: 'Left leg' }
      : { indices: [24, 26, 28], label: 'Right leg' }
  }

  async function startCamera() {
    setError('')
    setTrackingStatus('Connecting camera')

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      })

      streamRef.current = stream
      setCameraOn(true)
    } catch {
      setTrackingStatus('Camera unavailable')
      setError(
        'Camera access unavailable. Please allow camera permission and try again.'
      )
    }
  }

  // Attach the webcam stream to the video element.
  useEffect(() => {
    if (cameraOn && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current
      videoRef.current.play().catch(() => {
        setError('Unable to start the camera preview.')
      })
    }
  }, [cameraOn])

  // Initialize MediaPipe and continuously detect body landmarks.
  useEffect(() => {
    if (!cameraOn) return

    let animationFrame = 0
    let cancelled = false
    let landmarker: PoseLandmarker | null = null

    async function initializeTracking() {
      try {
        setTrackingStatus('Loading pose detection model')

        const vision = await FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm'
        )

        if (cancelled) return

        landmarker = await PoseLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath:
              'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        })

        if (cancelled) {
          landmarker.close()
          return
        }

        landmarkerRef.current = landmarker

        const video = videoRef.current
        const canvas = canvasRef.current

        if (!video || !canvas) {
          throw new Error('Camera preview could not be found.')
        }

        await video.play()
        setTrackingStatus('Looking for your body')

        function detectPose() {
          if (
            cancelled ||
            !video ||
            !canvas ||
            !landmarker ||
            video.readyState < 2
          ) {
            if (!cancelled) {
              animationFrame = requestAnimationFrame(detectPose)
            }
            return
          }

          const width = video.videoWidth
          const height = video.videoHeight

          if (!width || !height) {
            animationFrame = requestAnimationFrame(detectPose)
            return
          }

          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width
            canvas.height = height
          }

          const context = canvas.getContext('2d')
          if (!context) return

          context.clearRect(0, 0, width, height)

          try {
            const results = landmarker.detectForVideo(
              video,
              performance.now()
            )

            if (results.landmarks.length > 0) {
              const landmarks = results.landmarks[0] as PosePoint[]

              latestLandmarksRef.current = landmarks
              setTrackingStatus('Body detected')

              // Draw skeleton.
              context.strokeStyle = '#D8C4A8'
              context.lineWidth = Math.max(3, width / 250)
              context.lineCap = 'round'

              CONNECTIONS.forEach(([start, end]) => {
                const first = landmarks[start]
                const second = landmarks[end]

                if (
                  getLandmarkConfidence(first) < 0.3 ||
                  getLandmarkConfidence(second) < 0.3
                ) {
                  return
                }

                context.beginPath()
                context.moveTo(first.x * width, first.y * height)
                context.lineTo(second.x * width, second.y * height)
                context.stroke()
              })

              landmarks.forEach((point) => {
                if (getLandmarkConfidence(point) < 0.3) return

                context.beginPath()
                context.arc(
                  point.x * width,
                  point.y * height,
                  Math.max(4, width / 180),
                  0,
                  Math.PI * 2
                )

                context.fillStyle = '#FFFFFF'
                context.fill()
                context.lineWidth = 2
                context.strokeStyle = '#A39788'
                context.stroke()
              })

              // Select a leg once landmarks are sufficiently visible.
              // The selection stays locked for the entire session.
              if (
                sessionStatusRef.current === 'exercising' &&
                trackedLegRef.current === null
              ) {
                const selectedLeg = chooseVisibleLeg(landmarks)

                if (selectedLeg) {
                  trackedLegRef.current = selectedLeg.indices
                  setTrackedLegLabel(selectedLeg.label)
                  setTrackingStatus(`${selectedLeg.label} locked`)
                  setMovementMessage(
                    `${selectedLeg.label} detected. Begin with your knee comfortably bent.`
                  )
                  resetMovementPhaseAfterTrackingLoss()
                } else {
                  setTrackingStatus('Waiting for hip, knee and ankle')
                  setKneeAngle(null)
                  setMovementMessage(
                    'Move slightly farther into view so your hip, knee and ankle are visible.'
                  )
                }
              }

              const selectedLeg = trackedLegRef.current

              if (!selectedLeg) {
                setKneeAngle(null)
              } else {
                const [hip, knee, ankle] = selectedLeg
                const hipPoint = landmarks[hip]
                const kneePoint = landmarks[knee]
                const anklePoint = landmarks[ankle]

                const visibility = Math.min(
                  getLandmarkConfidence(hipPoint),
                  getLandmarkConfidence(kneePoint),
                  getLandmarkConfidence(anklePoint)
                )

                if (
                  !hipPoint ||
                  !kneePoint ||
                  !anklePoint ||
                  visibility < MIN_VISIBILITY
                ) {
                  setKneeAngle(null)
                  setTrackingStatus('Leg temporarily out of view')
                  setMovementMessage(
                    'Tracking paused. Bring the same hip, knee and ankle back into view.'
                  )

                  // Reset to the starting phase so a lost extended leg
                  // cannot be mistaken for a completed repetition.
                  resetMovementPhaseAfterTrackingLoss()
                } else {
                  setTrackingStatus(
                    sessionStatusRef.current === 'exercising'
                      ? `${trackedLegLabel} tracking`
                      : 'Body detected'
                  )

                  const rawAngle = calculateAngle(
                    hipPoint,
                    kneePoint,
                    anklePoint
                  )

                  if (
                    !Number.isFinite(rawAngle) ||
                    rawAngle < 35 ||
                    rawAngle > 178
                  ) {
                    setKneeAngle(null)
                    setTrackingStatus('Unreliable angle — reposition')
                    resetMovementPhaseAfterTrackingLoss()
                  } else {
                    // Median smoothing reduces single-frame jumps.
                    angleHistoryRef.current = [
                      ...angleHistoryRef.current.slice(-4),
                      rawAngle,
                    ]

                    const angle = getMedian(angleHistoryRef.current)
                    setKneeAngle(angle)

                    if (
                      sessionStatusRef.current === 'exercising' &&
                      angleHistoryRef.current.length >= 3
                    ) {
                      const now = performance.now()

                      if (phaseRef.current === 'bent') {
                        if (angle > EXTENSION_THRESHOLD) {
                          extensionFramesRef.current += 1
                        } else {
                          extensionFramesRef.current = 0
                        }

                        if (
                          extensionFramesRef.current >=
                            REQUIRED_EXTENSION_FRAMES &&
                          now - lastRepTimeRef.current >
                            MIN_REP_INTERVAL_MS
                        ) {
                          phaseRef.current = 'extended'
                          peakAngleRef.current = angle
                          extensionFramesRef.current = 0
                          returnFramesRef.current = 0

                          setMovementMessage(
                            'Extension detected. Slowly bend your knee again.'
                          )
                        }
                      } else {
                        peakAngleRef.current = Math.max(
                          peakAngleRef.current,
                          angle
                        )

                        if (angle < RETURN_THRESHOLD) {
                          returnFramesRef.current += 1
                        } else {
                          returnFramesRef.current = 0
                        }

                        if (
                          returnFramesRef.current >= REQUIRED_RETURN_FRAMES &&
                          repAnglesRef.current.length < TARGET_REPS
                        ) {
                          phaseRef.current = 'bent'
                          lastRepTimeRef.current = now

                          const completedAngle = peakAngleRef.current
                          peakAngleRef.current = 0
                          returnFramesRef.current = 0

                          const nextCount =
                            repAnglesRef.current.length + 1

                          repAnglesRef.current = [
                            ...repAnglesRef.current,
                            completedAngle,
                          ]

                          setRepAngles([...repAnglesRef.current])
                          setRepetitions(nextCount)

                          setMovementMessage(
                            `Repetition ${nextCount} recorded. Best extension: ${completedAngle}°.`
                          )

                          if (nextCount >= TARGET_REPS) {
                            const currentSetAngles = [
                              ...repAnglesRef.current,
                            ]

                            const best = Math.max(...currentSetAngles)
                            const average = Math.round(
                              currentSetAngles.reduce(
                                (sum, value) => sum + value,
                                0
                              ) / currentSetAngles.length
                            )

                            const currentSet = setNumberRef.current

                            const report: SetReport = {
                              setNumber: currentSet,
                              repetitions: currentSetAngles.length,
                              angles: currentSetAngles,
                              bestAngle: best,
                              averageAngle: average,
                              targetRepetitions: TARGET_REPS,
                            }

                            setSetReports((previous) => [
                              ...previous.filter(
                                (item) => item.setNumber !== currentSet
                              ),
                              report,
                            ])

                            updateStatus('resting')

                            const nextRestPhase =
                              currentSet < TARGET_SETS
                                ? 'set'
                                : 'exercise'

                            setRestPhase(nextRestPhase)

                            setMovementMessage(
                              nextRestPhase === 'set'
                                ? 'Set complete. Your prescribed rest period has started.'
                                : 'Exercise complete. Your final recovery period has started.'
                            )

                            speak(
                              nextRestPhase === 'set'
                                ? 'Set complete. Your rest period is starting.'
                                : 'Exercise complete. Your recovery period is starting.'
                            )
                          }
                        }
                      }
                    }
                  }
                }
              }
            } else {
              latestLandmarksRef.current = null
              setTrackingStatus('No body detected')
              setKneeAngle(null)
              setMovementMessage('Move into view of the camera.')
              if (sessionStatusRef.current === 'exercising') {
                setTrackingStatus('Waiting for body landmarks')
                resetMovementPhaseAfterTrackingLoss()
              } else {
                resetTrackingCounters()
              }
            }
          } catch (err) {
            console.error('Pose detection error:', err)
            setTrackingStatus('Tracking paused')
          }

          animationFrame = requestAnimationFrame(detectPose)
        }

        detectPose()
      } catch (err) {
        console.error('MediaPipe error:', err)

        if (!cancelled) {
          setTrackingStatus('Tracking unavailable')
          setError(
            'Unable to load pose detection. Check your internet connection and try again.'
          )
        }
      }
    }

    initializeTracking()

    return () => {
      cancelled = true
      cancelAnimationFrame(animationFrame)

      landmarker?.close()
      landmarkerRef.current = null

      const context = canvasRef.current?.getContext('2d')

      if (context && canvasRef.current) {
        context.clearRect(
          0,
          0,
          canvasRef.current.width,
          canvasRef.current.height
        )
      }
    }
  }, [cameraOn])

  // Automatically handle the OT-configured rest timer.
  useEffect(() => {
    if (sessionStatus !== 'resting') return

    setRestRemaining(restDuration)

    const endTime = Date.now() + restDuration * 1000

    const interval = window.setInterval(() => {
      const remaining = Math.max(
        0,
        Math.ceil((endTime - Date.now()) / 1000)
      )

      setRestRemaining(remaining)

      if (remaining <= 0) {
        window.clearInterval(interval)

        if (restPhase === 'set' && setNumber < TARGET_SETS) {
          setSetNumber((previous) => previous + 1)
          setNumberRef.current = setNumber + 1

          setRepetitions(0)
          repAnglesRef.current = []
          setRepAngles([])

          phaseRef.current = 'bent'
          lastRepTimeRef.current = 0
          resetTrackingCounters()

          updateStatus('exercising')

          setMovementMessage(
            'Rest complete. Begin your next set when ready.'
          )

          speak(
            'Rest complete. Begin your next set when you are ready.'
          )
        } else {
          updateStatus('completed')

          setMovementMessage(
            'Seated knee extension completed. Your report is ready.'
          )

          speak(
            'Recovery period complete. Please share how you felt during the exercise.'
          )

        }
      }
    }, 250)

    return () => window.clearInterval(interval)
  }, [sessionStatus, restDuration, setNumber, restPhase])

  function saveAndSendReport(
    status: 'completed' | 'incomplete' = 'completed'
  ) {
    if (completionSentRef.current) return

    completionSentRef.current = true

    const sets = [...setReports]

    // Completed sets already contain their repetitions.
    // Add current repetitions only if they are not in a saved set.
    const currentSetAlreadySaved = sets.some(
      (item) => item.setNumber === setNumber
    )

    const allAngles = sets.flatMap((item) => item.angles)

    if (!currentSetAlreadySaved) {
      allAngles.push(...repAnglesRef.current)
    }

    const totalReps = allAngles.length

    const report: KneeSessionReport = {
      id: `knee-${Date.now()}`,
      patientName: 'Knee Baby',
      exercise: 'Seated knee extension',
      completedAt: new Date().toISOString(),
      status,

      targetRepetitionsPerSet: TARGET_REPS,
      targetSets: TARGET_SETS,

      extensionThresholdDegrees: EXTENSION_THRESHOLD,
      returnThresholdDegrees: RETURN_THRESHOLD,
      restSeconds: restDuration,

      totalRepetitions: totalReps,

      bestExtensionAngle: allAngles.length
        ? Math.max(...allAngles)
        : null,

      averageExtensionAngle: allAngles.length
        ? Math.round(
            allAngles.reduce((sum, value) => sum + value, 0) /
              allAngles.length
          )
        : null,

      sets,
      repAngles: allAngles,

      dataQualityNote:
        'Angles are 2D webcam estimates and are not clinically validated. Camera position, occlusion, body orientation, and landmark quality can affect measurements.',
      safetyConfirmation: {
        spaceClear: safetyChecks[0],
        supportStable: safetyChecks[1],
        cameraReady: safetyChecks[2],
        confirmedAt: safetyConfirmedAt || new Date().toISOString(),
      },
      patientFeedback: {
        before: { rating: beforeFeeling, label: beforeFeeling === null ? 'Not provided' : painLabel(beforeFeeling), comment: beforeComment },
        during: { rating: null, label: 'Not provided', comment: '' },
        postExercise: { rating: duringFeeling, label: duringFeeling === null ? 'Not provided' : painLabel(duringFeeling), comment: duringComment },
      },
      aiAnalysisInput: {
        purpose:
          'Provide an OT-facing descriptive summary of this exercise session, not a diagnosis or treatment recommendation.',
        safetyConfirmation: {
          spaceClear: safetyChecks[0],
          supportStable: safetyChecks[1],
          cameraReady: safetyChecks[2],
          confirmedAt: safetyConfirmedAt || new Date().toISOString(),
        },
        priorityPatientFeedback: {
          beforeExercise: { rating: beforeFeeling, label: beforeFeeling === null ? 'Not provided' : painLabel(beforeFeeling), comment: beforeComment },
          duringExercise: { rating: null, label: 'Not provided', comment: '' },
          postExercise: { rating: duringFeeling, label: duringFeeling === null ? 'Not provided' : painLabel(duringFeeling), comment: duringComment },
          interpretation: "Treat patient-reported feelings and comments as high-priority context for OT review. Report them clearly, compare pre-exercise and post-exercise ratings, and do not infer a diagnosis from the patient's self-reported pain or discomfort rating.",
        },
        metrics: [
          'completed repetitions',
          'per-repetition peak knee angle',
          'per-set best angle',
          'per-set average angle',
          'session best and average angle',
          'number of completed sets',
          'data quality limitations',
        ],

        instruction:
          'Lead the summary with the patient-reported before- and after-exercise feedback. Highlight any lower rating or discomfort comment for OT review. Then describe observed performance and data limitations. Do not infer pain, strength, diagnosis, or clinical range of motion.',
      },
      
    }

    try {
      const previous = JSON.parse(
        localStorage.getItem(REPORTS_KEY) || '[]'
      )

      localStorage.setItem(
        REPORTS_KEY,
        JSON.stringify([...previous, report])
      )
    } catch (err) {
      console.error('Unable to save session report:', err)
    }
    sendReport(report).catch((err) =>
      console.error('Report server unavailable, saved locally only.', err)
    )


    onComplete(report)
  }

  function startSession() {
    if (!cameraOn) return

    completionSentRef.current = false
    setDuringFeeling(null)
    setDuringComment('')
    setFeedbackSubmitted(false)

    repAnglesRef.current = []
    setRepAngles([])
    setSetReports([])

    setRepetitions(0)
    setSetNumber(1)
    setNumberRef.current = 1

    // Do not require landmarks at the instant Start is pressed.
    // Detection will lock onto the best visible leg when it appears.
    trackedLegRef.current = null
    setTrackedLegLabel('Waiting for leg')
    latestLandmarksRef.current = null

    phaseRef.current = 'bent'
    lastRepTimeRef.current = 0
    resetTrackingCounters()

    updateStatus('exercising')

    setTrackingStatus('Waiting for hip, knee and ankle')
    setKneeAngle(null)
    setMovementMessage(
      'Session started. Sit side-on and bring your hip, knee and ankle into view.'
    )

    speak('Your seated knee extension session is starting.')
  }

  function pauseSession() {
    updateStatus('paused')
    resetTrackingCounters()

    setMovementMessage('Session paused.')
    speak('Session paused.')
  }

  function resumeSession() {
    updateStatus('exercising')

    phaseRef.current = 'bent'
    lastRepTimeRef.current = 0
    resetTrackingCounters()

    setMovementMessage(
      'Ready to continue. Begin with your knee bent.'
    )

    speak('You can continue when ready.')
  }

  function stopCamera() {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null

    setCameraOn(false)
    latestLandmarksRef.current = null
    trackedLegRef.current = null
    setTrackedLegLabel('Not selected')

    if (sessionStatusRef.current !== 'completed') {
      updateStatus('ready')
    }

    setTrackingStatus('Camera off')
    setKneeAngle(null)
    resetTrackingCounters()
  }


  useEffect(() => {
    return () => {
      window.speechSynthesis?.cancel()

      streamRef.current?.getTracks().forEach((track) => track.stop())

      landmarkerRef.current?.close()
    }
  }, [])

  useEffect(() => {
    if (sessionStatus === 'completed' && workflowStage === 'exercise') setWorkflowStage('post')
  }, [sessionStatus, workflowStage])

  // Keep the on-screen cue short and map it to the four agreed feedback colors.
  const guidance = (() => {
    if (error) return { tone: 'stop', message: 'Stop and check your position' }
    if (
      !cameraOn ||
      /out of view|no body|waiting for|looking for|unreliable|reposition/i.test(trackingStatus)
    ) {
      return { tone: 'adjust', message: cameraOn ? 'Keep your leg in view' : 'Enable camera to begin' }
    }
    if (sessionStatus === 'resting') return { tone: 'continue', message: 'Rest and recover' }
    if (sessionStatus === 'paused') return { tone: 'continue', message: 'Session paused' }
    if (sessionStatus === 'completed') return { tone: 'good', message: 'Session complete!' }
    if (sessionStatus === 'exercising' && kneeAngle !== null) {
      return { tone: 'good', message: 'Keep going!' }
    }
    return { tone: 'continue', message: 'Ready when you are' }
  })()


  const updateSafetyCheck = (index: number, checked: boolean) => {
    setSafetyChecks((previous) => previous.map((value, item) => item === index ? checked : value))
  }

  if (workflowStage === 'pre' || workflowStage === 'safety' || workflowStage === 'post') {
    const isPre = workflowStage === 'pre'
    const isSafety = workflowStage === 'safety'
    const isPost = workflowStage === 'post'
    const selectedPain = isPost ? duringFeeling : beforeFeeling
    const setSelectedPain = isPost ? setDuringFeeling : setBeforeFeeling
    const selectedComment = isPost ? duringComment : beforeComment
    const setSelectedComment = isPost ? setDuringComment : setBeforeComment
    const feedbackId = isPost ? 'post-exercise-feedback-comment' : 'pre-exercise-feedback-comment'
    return (
      <div className="dashboard">
        <header className="app-header">
          <button
            type="button"
            className="header-brand header-brand-button"
            onClick={onBack}
            aria-label="Return to patient home"
            title="Return to patient home"
          >
            <span className="mini-mark" aria-hidden="true">
              <svg viewBox="0 0 100 100" fill="none">
                <path d="M50 10 C72 25 80 40 50 50 C20 60 28 75 50 90" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
                <path d="M20 35 C35 15 65 15 80 35 C95 55 65 85 35 65" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
              </svg>
            </span>
            <span>kinetiQ</span>
          </button>
        </header>
        <main className="session-content workflow-gate">
          <span className="eyebrow">PATIENT EXERCISE WORKFLOW</span>
          <p className="workflow-step">{isPre ? 'STEP 1 OF 4' : isSafety ? 'STEP 2 OF 4' : 'STEP 4 OF 4'}</p>
          <h1>{isPre ? 'How are you feeling?' : isSafety ? 'Check your space' : 'How are you feeling now?'}</h1>
          {!isPre && <p className="session-subtitle">{isSafety ? 'Make sure you are safe and ready before you start.' : 'Please share how you feel after the exercise.'}</p>}
          {(isPre || isPost) && <section className="patient-feedback-card workflow-feedback-card">
            <h2>{isPre ? 'Pain or discomfort before exercise' : 'Pain or discomfort after exercise'}</h2>
            <p>Choose a number from 0 to 10.</p>
            <div className="pain-scale" role="group" aria-label={isPre ? 'Pain before exercise, from zero to ten' : 'Pain after exercise, from zero to ten'}>
              {Array.from({ length: 11 }, (_, value) => (
                <button key={value} type="button" className={`pain-scale-button pain-level-${value}${selectedPain === value ? ' selected' : ''}`} aria-label={`${value} out of 10`} aria-pressed={selectedPain === value} onClick={() => setSelectedPain(value)}>{value}</button>
              ))}
            </div>
            <div className="pain-scale-anchors" aria-hidden="true"><span><strong>0</strong>No pain</span><span><strong>5</strong>Moderate</span><span><strong>10</strong>Worst pain</span></div>
            <>
              <textarea id={feedbackId} className="feedback-comment-input" value={selectedComment} onChange={(event) => setSelectedComment(event.target.value)} rows={3} placeholder="Add an optional comment." />
            </>
          </section>}
          {isSafety && <section className="workflow-safety-card">
            <div className="workflow-video-placeholder" aria-label="Instructional video placeholder"></div>
            <h2>Before you begin</h2>
            <p>Check each item. You can continue when all three are checked.</p>
            <label><input type="checkbox" checked={safetyChecks[0]} onChange={(event) => updateSafetyCheck(0, event.target.checked)} /> My exercise space is clear.</label>
            <label><input type="checkbox" checked={safetyChecks[1]} onChange={(event) => updateSafetyCheck(1, event.target.checked)} /> My chair or support is stable.</label>
            <label><input type="checkbox" checked={safetyChecks[2]} onChange={(event) => updateSafetyCheck(2, event.target.checked)} /> My camera is ready.</label>
          </section>}
          <div className="workflow-actions">
            {isPre && <button className="primary-action" disabled={beforeFeeling === null} onClick={() => setWorkflowStage('safety')}>Continue</button>}
            {isSafety && <button className="primary-action" disabled={!safetyChecks.every(Boolean)} onClick={() => { setSafetyConfirmedAt(new Date().toISOString()); setWorkflowStage('exercise') }}>I'm ready</button>}
            {isPost && <button className="primary-action" disabled={duringFeeling === null} onClick={() => { setFeedbackSubmitted(true); saveAndSendReport('completed') }}>Submit and finish</button>}
          </div>
        </main>
      </div>
    )
  }

  return (
    <div className="dashboard knee-session-dashboard">
      <header className="app-header knee-session-header">
        <button
          type="button"
          className="knee-session-wordmark header-brand-button"
          onClick={onBack}
          aria-label="Return to patient home"
          title="Return to patient home"
        >
          <span className="knee-session-brand-mark" aria-hidden="true">
            <svg viewBox="0 0 100 100" fill="none">
              <path
                d="M50 10 C72 25 80 40 50 50 C20 60 28 75 50 90"
                stroke="currentColor"
                strokeWidth="5"
                strokeLinecap="round"
              />
              <path
                d="M20 35 C35 15 65 15 80 35 C95 55 65 85 35 65"
                stroke="currentColor"
                strokeWidth="5"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span>kinetiQ</span>
        </button>
        <span className="knee-header-spacer" aria-hidden="true" />
      </header>

      <main className="session-content knee-session-content">
        <span className="eyebrow">KNEE REHABILITATION</span>
        <h1>Exercise Session</h1>

        <div className={`live-guidance-banner guidance-${guidance.tone}`} role="status" aria-live="polite">
          <span className="guidance-symbol" aria-hidden="true">
            {guidance.tone === 'good' ? '✓' : guidance.tone === 'stop' ? '!' : guidance.tone === 'adjust' ? '↗' : '●'}
          </span>
          <span>{guidance.message}</span>
        </div>

        <div className="knee-session-layout">
          <section className="camera-card knee-camera-card">
            <div className="camera-heading">
              <div>
                <strong>LIVE CAMERA</strong>
                <p>Keep your hip, knee and ankle visible.</p>
              </div>
              <span className={`camera-status ${cameraOn ? 'active' : ''}`}>
                <span className="status-dot" /> {cameraOn ? 'Tracking' : 'Camera off'}
              </span>
            </div>

            <div className="camera-preview knee-camera-preview">
              {cameraOn ? (
                <div className="pose-stage">
                  <video ref={videoRef} autoPlay playsInline muted className="camera-video" />
                  <canvas ref={canvasRef} className="pose-canvas" />
                </div>
              ) : (
                <div className="camera-placeholder">
                  <div className="camera-symbol">▣</div>
                  <button type="button" className="preview-enable-button" onClick={startCamera}>Enable camera</button>
                </div>
              )}
            </div>

            <div className="tracking-indicator">
              <span className="tracking-dot" />
              <span>{trackingStatus}</span>
              {sessionStatus === 'exercising' && <span> · {trackedLegLabel}</span>}
            </div>
            {error && <p className="camera-error">{error}</p>}
            {cameraOn && <button className="secondary-action" onClick={stopCamera}>Turn camera off</button>}
          </section>

          <div className="knee-session-side-column">
            <section className="exercise-demo-card">
              <div className="knee-card-heading">
                <span className="demo-play-icon" aria-hidden="true">▶</span>
                <strong>EXERCISE DEMONSTRATION</strong>
              </div>
              <div className="knee-demo-animation" role="img" aria-label="Seated knee extension: bend your knee, then slowly straighten your leg">
                <svg viewBox="0 0 620 220" aria-hidden="true">
                  <g className="demo-person demo-person-static" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="112" cy="40" r="18" />
                    <path d="M105 60 L105 132 L165 132 L165 175 M105 88 L145 111 L180 111" />
                    <path d="M105 132 L83 175 L185 175" />
                    <path d="M145 111 L145 142 L165 155" />
                  </g>
                  <path d="M260 108 H335 M315 88 L337 108 L315 128" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" />
                  <g className="demo-person demo-person-moving" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="438" cy="40" r="18" />
                    <path d="M431 60 L431 132 L491 132 L491 175 M431 88 L471 111 L506 111" />
                    <path d="M431 132 L409 175 L511 175" />
                    <path className="demo-moving-leg" d="M471 111 L506 111 L556 111" />
                    <path d="M556 111 L565 121" />
                  </g>
                  <path d="M548 85 L558 67 M572 91 L590 81" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
                </svg>
                <div className="demo-caption">Bend <span>→</span> Slowly straighten</div>
              </div>
            </section>

            <div className="knee-session-metrics">
              <div className="knee-metric-tile">
                <span>REPS</span>
                <strong>{repetitions}/{TARGET_REPS}</strong>
              </div>
              <div className="knee-metric-tile">
                <span>SETS</span>
                <strong>{setNumber}/{TARGET_SETS}</strong>
              </div>
              <div className={`knee-metric-tile ${sessionStatus === 'resting' ? 'resting' : ''}`}>
                <span>REST</span>
                <strong>{sessionStatus === 'resting' ? `${restRemaining}s` : `${restDuration}s`}</strong>
              </div>
            </div>

            <div className="knee-session-controls">
              {sessionStatus === 'ready' && <button className="primary-action" disabled={!cameraOn} onClick={startSession}>Start</button>}
              {sessionStatus === 'exercising' && <button className="primary-action" onClick={pauseSession}>Pause session</button>}
              {sessionStatus === 'paused' && <button className="primary-action" onClick={resumeSession}>Resume session</button>}
              {sessionStatus === 'resting' && <button className="primary-action" onClick={pauseSession}>Pause session</button>}
            </div>
            {sessionStatus === 'completed' && feedbackSubmitted && (
              <p className="analysis-feedback" role="status">Your feedback has been saved for your therapist.</p>
            )}
          </div>
        </div>

        <p className="demo-note knee-demo-note">
          Experimental movement tracking. Knee angles are estimated from a 2D webcam view and are not clinically validated. Stop if you experience pain and follow your therapist's instructions.
        </p>
      </main>
    </div>
  )
}

export default KneeSession
