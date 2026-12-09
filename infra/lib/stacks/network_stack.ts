import { Stack, type StackProps } from 'aws-cdk-lib';
import {
  GatewayVpcEndpointAwsService,
  Port,
  SecurityGroup,
  SubnetType,
  Vpc,
} from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';
import { APP_REGION, namePrefix, type EnvironmentConfig } from '../config';

export interface NetworkStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
}

/**
 * VPC across two AZs with private isolated subnets only (tech spec §15.1): no NAT gateway,
 * no internet gateway route and no interface endpoints. In-VPC Lambdas reach S3 through the
 * free gateway endpoint and Aurora directly.
 */
export class NetworkStack extends Stack {
  public readonly vpc: Vpc;
  public readonly lambdaSecurityGroup: SecurityGroup;
  public readonly databaseSecurityGroup: SecurityGroup;

  /**
   * Fixed zone names avoid an availability-zone lookup, which would need AWS credentials at
   * synth time. Zones a and b exist in every account in this region.
   */
  public override get availabilityZones(): string[] {
    return [`${APP_REGION}a`, `${APP_REGION}b`];
  }

  public constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const prefix = namePrefix(props.environment.name);

    this.vpc = new Vpc(this, 'Vpc', {
      vpcName: `${prefix}vpc`,
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: SubnetType.PRIVATE_ISOLATED }],
      gatewayEndpoints: {
        S3: { service: GatewayVpcEndpointAwsService.S3 },
      },
    });

    // Isolated subnets have no route to the internet, so open egress only reaches the VPC
    // itself (Aurora) and the S3 gateway endpoint.
    this.lambdaSecurityGroup = new SecurityGroup(this, 'LambdaSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: `${prefix}lambda`,
      description: `DemandPro ${props.environment.name} in-VPC Lambda functions`,
      allowAllOutbound: true,
    });

    this.databaseSecurityGroup = new SecurityGroup(this, 'DatabaseSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: `${prefix}database`,
      description: `DemandPro ${props.environment.name} Aurora cluster`,
      allowAllOutbound: false,
    });
    this.databaseSecurityGroup.addIngressRule(
      this.lambdaSecurityGroup,
      Port.tcp(5432),
      'PostgreSQL from in-VPC Lambda functions',
    );
  }
}
