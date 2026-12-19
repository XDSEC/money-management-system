pipeline {
    agent any
    stages {
        stage('Checkout') {
            steps { checkout scm }
        }

        stage('Sync Code') {
            steps {
                sshagent(credentials: ['ledger-deploy']) {
                    sh '''
                        rsync -az --delete -e "ssh -p ${DEPLOY_PORT}" \
                          --exclude='.git' \
                          --exclude='node_modules' \
                          --exclude='.env' \
                          --exclude='data' \
                          --exclude='replica' \
                          ./ ${DEPLOY_HOST}:${DEPLOY_DIR}/
                    '''
                }
            }
        }

        stage('Install Deps on Target') {
            steps {
                sshagent(credentials: ['ledger-deploy']) {
                    sh '''
                        ssh -p ${DEPLOY_PORT} ${DEPLOY_HOST} "cd ${DEPLOY_DIR} && pnpm install --frozen-lockfile --prod"
                    '''
                }
            }
        }

        stage('Restart') {
            steps {
                sshagent(credentials: ['ledger-deploy']) {
                    sh '''
                        ssh -p ${DEPLOY_PORT} ${DEPLOY_HOST} "sudo systemctl restart ${SERVICE} && sleep 3 && sudo systemctl is-active ${SERVICE}"
                    '''
                }
            }
        }
    }
    post {
        failure {
            echo "Deploy failed, check journalctl -u ${env.SERVICE} on target"
        }
    }
}